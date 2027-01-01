// Shared Telegram Bot UI design system: canonical icons, formatting (Kyiv TZ),
// Bot API 9.4+ styled buttons, rich cards with expandable blockquotes & link_preview_options,
// persistent ReplyKeyboardMarkup, scoped BOT_COMMANDS, and Chat Menu Button.

export const ICONS = Object.freeze({
  // Entities
  home: "🏠",
  projects: "📁",
  missions: "🧠",
  machines: "🖥",
  approvals: "✅",
  spend: "💰",
  triggers: "⚡",
  playbooks: "📘",
  agents: "🤖",
  notify: "🔔",
  help: "❓",
  dashboard: "🌐",
  pr: "🔀",
  report: "📄",
  gate: "⛩",
  schedule: "⏰",
  webhook: "🔗",
  event: "⚡",
  menu: "⌨️",
  tasks: "📋",
  // Actions
  back: "⬅",
  refresh: "🔄",
  approve: "✅",
  reject: "❌",
  stop: "⏹",
  resume: "▶",
  pause: "⏸",
  enable: "▶",
  disable: "⏸",
  nudge: "💬",
  add: "➕",
  fire: "⚡",
  wake: "⚡",
  retry: "🔁",
  inspect: "🔍",
  cancel: "✖",
  prev: "◀",
  next: "▶",
  mute: "🔕",
  unmute: "🔔",
  followup: "↪",
  open: "🌐",
  // Status dots
  live: "🟢",
  online: "🟢",
  waiting: "🟡",
  warn: "🟡",
  down: "🔴",
  failed: "🔴",
  offline: "⚫",
  unknown: "⚪",
  running: "🔵",
  done: "✅",
  budgetStop: "⛔",
  stopped: "⏹",
});

export const TELEGRAM_TEXT_MAX = 4096;
export const TELEGRAM_CAPTION_MAX = 1024;
export const TELEGRAM_CALLBACK_MAX_BYTES = 64;

// Canonical command menu registered via setMyCommands (default + authorized chat scope).
export const BOT_COMMANDS = Object.freeze([
  { command: "start", description: "Open Swarm panel & quick menu keyboard" },
  { command: "panel", description: "Main Swarm control panel" },
  { command: "missions", description: "List & filter missions" },
  { command: "mission", description: "Start a mission: /mission [@project] <goal>" },
  { command: "pipeline", description: "Run a playbook: /pipeline <playbook> <task>" },
  { command: "projects", description: "Projects & environment health" },
  { command: "approvals", description: "Pending approvals & gates" },
  { command: "triggers", description: "Manage cron, webhook & event triggers" },
  { command: "playbooks", description: "Active & recent playbook runs" },
  { command: "machines", description: "Worker nodes: CPU, RAM & drain" },
  { command: "agents", description: "List & control swarm agents" },
  { command: "spend", description: "Today & 24h spend summary" },
  { command: "notify", description: "Notification & quiet-mode settings" },
  { command: "menu", description: "Show or hide quick menu (/menu hide)" },
  { command: "help", description: "Commands & usage guide" },
]);

// Persistent ReplyKeyboard layout (3x3 compact grid, fits 390px mobile without wrapping).
export const REPLY_MENU_ROWS = Object.freeze([
  [
    { text: ICONS.home + " Panel", cmd: "panel", style: "primary" },
    { text: ICONS.missions + " Missions", cmd: "missions" },
    { text: ICONS.projects + " Projects", cmd: "projects" },
  ],
  [
    { text: ICONS.approvals + " Approvals", cmd: "approvals" },
    { text: ICONS.triggers + " Triggers", cmd: "triggers" },
    { text: ICONS.playbooks + " Playbooks", cmd: "playbooks" },
  ],
  [
    { text: ICONS.machines + " Machines", cmd: "machines" },
    { text: ICONS.agents + " Agents", cmd: "agents" },
    { text: ICONS.spend + " Spend", cmd: "spend" },
  ],
]);

const REPLY_MENU_MAP = new Map(
  REPLY_MENU_ROWS.flat().map((item) => [item.text, item.cmd])
);

export function buildReplyKeyboard() {
  return {
    keyboard: REPLY_MENU_ROWS.map((row) =>
      row.map((b) => (b.style ? { text: b.text, style: b.style } : { text: b.text }))
    ),
    is_persistent: true,
    resize_keyboard: true,
    input_field_placeholder: "Send /mission <goal> or pick a section…",
  };
}

export function buildRemoveKeyboard() {
  return { remove_keyboard: true };
}

export function matchReplyKeyboardText(rawText) {
  const t = String(rawText || "").trim();
  return REPLY_MENU_MAP.get(t) || null;
}

// Chat menu button: opens Swarm Dashboard as a Telegram Mini App when HTTPS URL is configured,
// otherwise falls back cleanly to the native Bot Commands menu.
export function buildChatMenuButton(publicUrl) {
  const url = String(publicUrl || "").trim();
  if (/^https:\/\/[^\/\s]+/i.test(url)) {
    return {
      type: "web_app",
      text: "Swarm UI",
      web_app: { url },
    };
  }
  return { type: "commands" };
}

// ---------- Formatting helpers ----------
export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function short(s, n = 24) {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, Math.max(1, n - 1)) + "…" : t;
}

export function usd(n) {
  return "$" + Number(n || 0).toFixed(2);
}

export function fmtTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return "0";
  if (v >= 1_000_000) return (v / 1_000_000).toFixed(1) + "M";
  if (v >= 1000) return (v / 1000).toFixed(1) + "k";
  return String(Math.round(v));
}

export function fmtDurSec(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m" + (s % 60 ? " " + (s % 60) + "s" : "");
  const h = Math.floor(m / 60);
  if (h < 48) return h + "h" + (m % 60 ? " " + (m % 60) + "m" : "");
  return Math.floor(h / 24) + "d " + (h % 24) + "h";
}

export function fmtDurMs(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  return fmtDurSec(ms / 1000);
}

export function progressBar(pct, width = 10) {
  const p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const filled = Math.round((p / 100) * width);
  return "█".repeat(filled) + "░".repeat(Math.max(0, width - filled)) + " " + p + "%";
}

export function kyivTime(t = new Date()) {
  const d = t instanceof Date ? t : new Date(t);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Kyiv",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short",
  }).formatToParts(d);
  const get = (k) => parts.find((x) => x.type === k)?.value || "";
  const zone = get("timeZoneName").replace("GMT+2", "EET").replace("GMT+3", "EEST");
  return get("hour") + ":" + get("minute") + (zone ? " " + zone : "");
}

export function kyivDateTime(t = new Date()) {
  const d = t instanceof Date ? t : new Date(t);
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Kyiv",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);
  const get = (k) => parts.find((x) => x.type === k)?.value || "";
  return get("day") + "." + get("month") + " " + get("hour") + ":" + get("minute") + " EET";
}

export function missionIcon(status) {
  if (status === "waiting_human") return ICONS.waiting;
  if (status === "running") return ICONS.running;
  if (status === "done") return ICONS.done;
  if (status === "budget_stopped") return ICONS.budgetStop;
  if (status === "stopped" || status === "cancelled") return ICONS.stopped;
  return ICONS.failed;
}

export function envHealthLabel(status) {
  if (status === "ok" || status === "live") return ICONS.live + " LIVE";
  if (status === "down") return ICONS.down + " DOWN";
  return ICONS.unknown + " unknown";
}

export function escalationKindLabel(kind) {
  if (kind === "pr_ready") return "PR ready";
  if (kind === "no_progress") return "No progress";
  if (kind === "max_cycles") return "Max cycles";
  if (kind === "supervisor_output") return "Supervisor output";
  return "Escalation";
}

export function triggerKindIcon(kind) {
  if (kind === "cron") return ICONS.schedule;
  if (kind === "webhook") return ICONS.webhook;
  return ICONS.event;
}

export function statusDot(status) {
  const s = String(status || "").toLowerCase();
  if (["ok", "live", "online", "enabled", "succeeded", "completed", "done", "fired"].includes(s)) return ICONS.live;
  if (["running", "starting", "in_progress", "queued", "active"].includes(s)) return ICONS.running;
  if (["waiting_human", "waiting_approval", "waiting_gate", "warn", "stuck", "skipped", "draining"].includes(s)) return ICONS.waiting;
  if (["down", "failed", "error", "over", "rejected", "budget_stopped"].includes(s)) return ICONS.down;
  if (["offline", "disabled", "stopped", "cancelled"].includes(s)) return ICONS.offline;
  return ICONS.unknown;
}

// ---------- Buttons (Bot API 9.4+ style: primary | success | danger) ----------
const VALID_STYLES = new Set(["primary", "success", "danger"]);

export function clampCallbackData(data) {
  const s = String(data ?? "");
  if (Buffer.byteLength(s, "utf8") <= TELEGRAM_CALLBACK_MAX_BYTES) return s;
  let out = s;
  while (out.length > 0 && Buffer.byteLength(out, "utf8") > TELEGRAM_CALLBACK_MAX_BYTES) {
    out = out.slice(0, -1);
  }
  return out;
}

export function btn(text, data, style = null) {
  const b = { text: String(text), callback_data: clampCallbackData(data) };
  if (style && VALID_STYLES.has(style)) b.style = style;
  return b;
}

export function urlBtn(text, url, style = null) {
  const b = { text: String(text), url: String(url) };
  if (style && VALID_STYLES.has(style)) b.style = style;
  return b;
}

export function webAppBtn(text, url, style = null) {
  const b = { text: String(text), web_app: { url: String(url) } };
  if (style && VALID_STYLES.has(style)) b.style = style;
  return b;
}

// Consistent navigation footer row: [⬅ Back] [🔄 Refresh] [🏠 Home]
export function footerRow({ back = null, refresh = null, home = true } = {}) {
  const row = [];
  if (back) row.push(btn(ICONS.back + " " + back.label, back.data));
  if (refresh) row.push(btn(ICONS.refresh + " Refresh", refresh));
  if (home) row.push(btn(ICONS.home + " Home", "cp:menu"));
  return row;
}

// Consistent pagination row: [◀ Prev] [📄 1/3] [Next ▶]
export function pagerRow(prefix, page, pages) {
  if (!pages || pages <= 1) return null;
  const row = [];
  if (page > 1) row.push(btn(ICONS.prev + " Prev", prefix + ":" + (page - 1)));
  row.push(btn(ICONS.tasks + " " + page + "/" + pages, "noop"));
  if (page < pages) row.push(btn("Next " + ICONS.next, prefix + ":" + (page + 1)));
  return row;
}

// Pack buttons into a clean 2-column grid.
export function grid2(items) {
  const list = (items || []).filter(Boolean);
  const rows = [];
  for (let i = 0; i < list.length; i += 2) rows.push(list.slice(i, i + 2));
  return rows;
}

// ---------- Rich Card renderer ----------
// Supports Bot API HTML tags including <blockquote expandable> and LinkPreviewOptions.
export function renderRichCard({
  icon = "",
  title = "Swarm",
  id = "",
  statusLine = "",
  subtitle = "",
  progressPct = null,
  elapsedMs = null,
  etaMs = null,
  lines = [],
  quote = "",
  expandableQuote = "",
  footer = "",
  buttons = [],
  linkPreviewUrl = "",
} = {}) {
  const header = (icon ? icon + " " : "") + "<b>" + esc(title) + "</b>" + (id ? " · <code>" + esc(id) + "</code>" : "");
  const meta = [];
  if (progressPct != null && Number.isFinite(Number(progressPct))) meta.push("<code>" + progressBar(progressPct) + "</code>");
  if (elapsedMs != null && Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) >= 0) meta.push("⏱ " + fmtDurMs(elapsedMs));
  if (etaMs != null && Number.isFinite(Number(etaMs)) && Number(etaMs) > 0) meta.push("ETA ~" + fmtDurMs(etaMs));

  const bodyLines = (lines || []).filter((l) => l != null && String(l).length > 0).map((l) => String(l));
  const cleanFooter = footer ? "<i>" + esc(footer) + "</i>" : "";

  // Auto-promote long quotes (> 140 chars or > 2 newlines) to <blockquote expandable>
  const rawExp = String(expandableQuote || "").trim();
  const rawQuote = String(quote || "").trim();
  const isExp = Boolean(rawExp) || rawQuote.length > 140 || (rawQuote.match(/\n/g) || []).length >= 2;
  const cleanQuote = rawExp || rawQuote;

  const assemble = (qText, bLines) => {
    const out = [header];
    if (statusLine) out.push(String(statusLine));
    if (subtitle) out.push("<i>" + esc(short(subtitle, 280)) + "</i>");
    if (meta.length) out.push(meta.join(" · "));
    if (bLines.length) out.push(bLines.join("\n"));
    if (qText) {
      out.push(isExp ? "<blockquote expandable>" + esc(qText) + "</blockquote>" : "<blockquote>" + esc(qText) + "</blockquote>");
    }
    if (cleanFooter) out.push(cleanFooter);
    return out.join("\n");
  };

  let q = cleanQuote.slice(0, 1200);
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
  const link_preview_options = linkPreviewUrl
    ? { is_disabled: false, url: String(linkPreviewUrl), prefer_large_media: true, show_above_text: false }
    : { is_disabled: true };

  return { html, text: html, rows, link_preview_options };
}

// Rich card for trigger fires (cron / webhook / event).
export function buildTriggerFireCard(trigger, run, { openBtn = null, kyivTimeFn = kyivTime } = {}) {
  const st = String(run?.status || "fired");
  const kind = trigger?.kind || "event";
  const lines = [
    statusDot(st) + " Status: <b>" + esc(st) + "</b> · " + triggerKindIcon(kind) + " " + esc(kind),
  ];
  if (trigger?.schedule) lines.push(ICONS.schedule + " Schedule: <code>" + esc(trigger.schedule) + "</code>");
  if (run?.missionId) lines.push(ICONS.missions + " Mission: <code>" + esc(run.missionId) + "</code>");
  if (run?.playbookRunId) lines.push(ICONS.playbooks + " Playbook run: <code>" + esc(run.playbookRunId) + "</code>");
  if (run?.reason) lines.push("Reason: " + esc(short(run.reason, 180)));

  const quote = run?.error || run?.summary || "";
  const nav = [];
  if (run?.missionId) nav.push(btn(ICONS.missions + " View Mission", "cp:msn:" + run.missionId, "primary"));
  if (openBtn) {
    nav.push(
      run?.missionId
        ? openBtn({ view: "missions", mission: run.missionId }, ICONS.open + " Open in Swarm")
        : openBtn({ view: "triggers" }, ICONS.open + " Open Triggers")
    );
  }
  const rows = [];
  if (nav.length) rows.push(nav);
  rows.push(footerRow({ back: { label: "Triggers", data: "cp:triggers" } }));

  return renderRichCard({
    icon: ICONS.triggers,
    title: "Trigger · " + short(trigger?.name || "Trigger", 34),
    id: run?.id ? String(run.id).slice(-6) : "",
    lines,
    expandableQuote: quote,
    footer: "Updated " + kyivTimeFn(),
    buttons: rows,
  });
}

// Card asking a human to approve or reject a trigger run that is waiting for approval.
export function buildTriggerApprovalCard(trigger, run, { openBtn = null, kyivTimeFn = kyivTime, decision = null } = {}) {
  const st = String(decision || run?.status || "waiting_approval");
  const kind = trigger?.kind || run?.kind || "event";
  const lines = [
    statusDot(st) + " Status: <b>" + esc(st.replace(/_/g, " ")) + "</b> · " + triggerKindIcon(kind) + " " + esc(kind),
  ];
  const target = run?.target || {};
  if (target.title) lines.push(ICONS.missions + " " + esc(target.type === "playbook" ? "Playbook" : "Mission") + ": <b>" + esc(short(target.title, 80)) + "</b>");
  if (run?.missionId) lines.push(ICONS.missions + " Mission: <code>" + esc(run.missionId) + "</code>");
  if (run?.pipelineRunId) lines.push(ICONS.playbooks + " Playbook run: <code>" + esc(run.pipelineRunId) + "</code>");
  if (st === "waiting_approval" && run?.expiresAt) lines.push(ICONS.waiting + " Expires: " + esc(kyivTimeFn(new Date(run.expiresAt))));
  const rows = [];
  if (st === "waiting_approval" && run?.id && run?.triggerId) {
    rows.push([
      btn(ICONS.approve + " Approve", "trg:approve:" + run.triggerId + ":" + run.id, "success"),
      btn(ICONS.reject + " Reject", "trg:reject:" + run.triggerId + ":" + run.id, "danger"),
    ]);
  }
  const nav = [];
  if (run?.missionId) nav.push(btn(ICONS.missions + " View Mission", "cp:msn:" + run.missionId, "primary"));
  if (openBtn) nav.push(openBtn({ view: "triggers" }, ICONS.open + " Open Triggers"));
  if (nav.length) rows.push(nav);
  rows.push(footerRow({ back: { label: "Triggers", data: "cp:triggers" } }));
  return renderRichCard({
    icon: ICONS.approvals,
    title: "Trigger approval · " + short(trigger?.name || run?.triggerName || "Trigger", 30),
    id: run?.id ? String(run.id).slice(-6) : "",
    lines,
    expandableQuote: target.summary || "",
    footer: "Updated " + kyivTimeFn(),
    buttons: rows,
  });
}

// Standardized Help card.
export function buildHelpCard({ openBtn = null } = {}) {
  const lines = [
    "<b>" + ICONS.missions + " Missions &amp; Playbooks</b>",
    "• <code>/mission [@project] &lt;goal&gt;</code> — start a mission",
    "• <code>/pipeline &lt;playbook&gt; &lt;task&gt;</code> — run a playbook",
    "• <code>/missions [active|waiting|done|all]</code> — list missions",
    "• <code>/playbooks</code> — active &amp; recent runs",
    "",
    "<b>" + ICONS.projects + " Operations</b>",
    "• <code>/panel</code> — main control panel",
    "• <code>/projects</code> — projects &amp; environment health",
    "• <code>/approvals</code> — pending approvals &amp; gates",
    "• <code>/triggers</code> — cron, webhook &amp; event triggers",
    "• <code>/machines</code> · <code>/agents</code> · <code>/spend</code>",
    "",
    "<b>" + ICONS.notify + " Controls</b>",
    "• <code>/notify</code> · <code>/mute 2h</code> · <code>/unmute</code>",
    "• <code>/menu</code> · <code>/menu hide</code> — toggle quick keyboard",
    "• Reply to any mission card to nudge its Supervisor",
  ];
  const rows = [];
  if (openBtn) rows.push([openBtn({}, ICONS.open + " Open Swarm Dashboard", "primary")]);
  rows.push(footerRow({ home: true }));
  return renderRichCard({
    icon: ICONS.help,
    title: "Swarm Bot Help",
    lines,
    footer: "Tip: tap buttons on the quick keyboard below anytime",
    buttons: rows,
  });
}

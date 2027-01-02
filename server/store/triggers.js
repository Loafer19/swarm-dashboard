// Triggers v1: cron schedules, authenticated webhooks, and internal event chains.
// Persisted in SQLite (triggers + trigger_runs + meta.triggers_paused).
import crypto from "node:crypto";
import { openDatabase, databaseTransaction, readMissionArchive } from "./db.js";
import { readJson } from "./data-dir.js";
import { createPrReviewComments } from "./pr-review-comments.js";
import {
  DEFAULT_TZ,
  isValidTimeZone,
  parseCron,
  matchesCron,
  nextCronTimes,
  describeCron,
  formatZonedDate,
} from "./cron.js";

const KINDS = new Set(["cron", "webhook", "event"]);
const TARGET_TYPES = new Set(["mission", "playbook"]);
const CONCURRENCY_MODES = new Set(["skip", "queue", "allow"]);
const EVENT_TYPES = new Set([
  "mission.completed",
  "mission.failed",
  "mission.pr_ready",
  "pipeline.completed",
  "pipeline.failed",
]);
const ACTIVE_MISSION = new Set(["running", "waiting_human"]);
const ACTIVE_PIPELINE = new Set(["running", "waiting_approval"]);
const MAX_QUEUE_PER_TRIGGER = 10;
const MAX_RUNS_PER_TRIGGER = 200;

function nowIso() { return new Date().toISOString(); }
function uid(prefix) { return prefix + "_" + Date.now().toString(36) + "_" + crypto.randomBytes(3).toString("hex"); }
function genSecret() { return crypto.randomBytes(24).toString("hex"); }
function bad(msg, status = 400) { const e = new Error(msg); e.status = status; return e; }

function clamp(v, lo, hi, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

function getPath(obj, pathStr) {
  if (obj == null || !pathStr) return undefined;
  const parts = String(pathStr).split(".").filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    if (part === "__proto__" || part === "constructor" || part === "prototype") return undefined;
    cur = cur[part];
  }
  return cur;
}

function stringifyTemplateVal(val, maxLen = 4000) {
  if (val == null) return "";
  if (typeof val === "string") return val.slice(0, maxLen);
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  try {
    return JSON.stringify(val).slice(0, maxLen);
  } catch {
    return String(val).slice(0, maxLen);
  }
}

export function renderTemplate(text, ctx = {}) {
  if (text == null) return "";
  return String(text).replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key) => {
    const val = getPath(ctx, key);
    return stringifyTemplateVal(val);
  });
}

export function verifyWebhookSignature(secret, rawBody, headers = {}) {
  if (!secret) return false;
  const raw = headers["x-swarm-signature"] || headers["x-hub-signature-256"] || "";
  const sig = String(Array.isArray(raw) ? raw[0] : raw).trim();
  if (!sig) return false;
  const hex = sig.toLowerCase().startsWith("sha256=") ? sig.slice(7).trim().toLowerCase() : sig.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) return false;
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ""), "utf8");
  const expected = crypto.createHmac("sha256", String(secret)).update(buf).digest("hex");
  const A = Buffer.from(hex, "hex");
  const B = Buffer.from(expected, "hex");
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function extractLabels(payload) {
  const out = new Set();
  if (!payload || typeof payload !== "object") return out;
  if (typeof payload.label === "string") out.add(payload.label.toLowerCase());
  else if (payload.label && typeof payload.label.name === "string") out.add(payload.label.name.toLowerCase());
  for (const list of [payload.labels, payload.pull_request?.labels, payload.issue?.labels]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string") out.add(item.toLowerCase());
      else if (item && typeof item.name === "string") out.add(item.name.toLowerCase());
    }
  }
  return out;
}

// A pathEquals rule accepts one value, a comma-separated list ("opened, reopened") or an array
// (value: [...] or values: [...]). The payload value must equal any of them (case-insensitive).
// pull_request actions that start a review; closed/labeled/edited deliveries never touch the comment.
const COMMENT_ACTIONS = new Set(["opened", "synchronize", "reopened", "ready_for_review"]);

export function expectedValues(rule) {
  const raw = Array.isArray(rule?.values) ? rule.values : Array.isArray(rule?.value) ? rule.value : String(rule?.value ?? "").split(",");
  const out = raw.map((v) => String(v ?? "").trim().toLowerCase()).filter(Boolean);
  return out.length ? out : [""];
}

export function matchWebhookFilter(filter, payload, headers = {}) {
  if (!filter || typeof filter !== "object") return { matched: true };
  if (filter.headerEvent && String(filter.headerEvent).trim()) {
    const wanted = String(filter.headerEvent)
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const actual = String(
      headers["x-github-event"] || headers["x-swarm-event"] || ""
    ).trim().toLowerCase();
    if (!actual || !wanted.includes(actual)) {
      return { matched: false, reason: "header_event_mismatch" };
    }
  }
  if (Array.isArray(filter.pathEquals) && filter.pathEquals.length) {
    for (const rule of filter.pathEquals) {
      const p = String(rule?.path || "").trim();
      if (!p) continue;
      const expected = expectedValues(rule);
      const actual = getPath(payload, p);
      if (actual === undefined || !expected.includes(String(actual).trim().toLowerCase())) {
        return { matched: false, reason: "path_mismatch:" + p };
      }
    }
  }
  if (filter.containsLabel && String(filter.containsLabel).trim()) {
    const wantLabel = String(filter.containsLabel).trim().toLowerCase();
    const labels = extractLabels(payload);
    if (!labels.has(wantLabel)) {
      return { matched: false, reason: "label_mismatch" };
    }
  }
  return { matched: true };
}

function normalizeRuleValue(r) {
  const list = Array.isArray(r.values) ? r.values : Array.isArray(r.value) ? r.value : null;
  if (!list) return String(r.value ?? "").trim().slice(0, 200);
  const vals = [...new Set(list.map((v) => String(v ?? "").trim()).filter(Boolean))].slice(0, 20);
  return vals.length === 1 ? vals[0].slice(0, 200) : vals.map((v) => v.slice(0, 200));
}

function normalizeTriggerInput(input = {}, existing = null) {
  const name = String(input.name ?? existing?.name ?? "").trim().slice(0, 120);
  if (!name) throw bad("name is required");
  const kind = String(input.kind ?? existing?.kind ?? "").trim().toLowerCase();
  if (!KINDS.has(kind)) throw bad("kind must be cron, webhook, or event");
  const enabled = input.enabled != null ? Boolean(input.enabled) : (existing ? Boolean(existing.enabled) : true);
  const concurrency = CONCURRENCY_MODES.has(String(input.concurrency ?? existing?.concurrency ?? "skip").toLowerCase())
    ? String(input.concurrency ?? existing?.concurrency ?? "skip").toLowerCase()
    : "skip";
  const cooldownSec = Math.round(clamp(input.cooldownSec ?? existing?.cooldownSec ?? 0, 0, 86400, 0));
  const rawApproval = input.approval !== undefined ? input.approval : existing?.approval;
  const approvalObj = rawApproval && typeof rawApproval === "object" ? rawApproval : null;
  const approval = {
    required: approvalObj ? approvalObj.required === true : rawApproval === true,
    expiresHours: Math.round(clamp(
      approvalObj?.expiresHours ?? existing?.approval?.expiresHours ?? 24,
      1, 720, 24
    )),
  };

  let cron = null;
  if (kind === "cron") {
    const raw = input.cron || existing?.cron || {};
    const expr = String(raw.expr || "").trim();
    const tz = String(raw.tz || DEFAULT_TZ).trim() || DEFAULT_TZ;
    if (!isValidTimeZone(tz)) throw bad("invalid timezone: " + tz);
    try { parseCron(expr); } catch (e) { throw bad("invalid cron expression: " + (e.message || e)); }
    const catchUp = raw.catchUp === "fire_once" ? "fire_once" : "skip";
    cron = { expr, tz, catchUp };
  }

  let webhook = null;
  if (kind === "webhook") {
    const raw = input.webhook || existing?.webhook || {};
    const secret = existing?.webhook?.secret || (typeof raw.secret === "string" && raw.secret.trim().length >= 16 ? raw.secret.trim() : genSecret());
    const rateLimitPerMin = Math.round(clamp(raw.rateLimitPerMin ?? 30, 1, 600, 30));
    const rf = raw.filter || {};
    const pathEquals = Array.isArray(rf.pathEquals)
      ? rf.pathEquals
          .filter((r) => r && String(r.path || "").trim())
          .slice(0, 20)
          .map((r) => ({ path: String(r.path).trim().slice(0, 120), value: normalizeRuleValue(r) }))
      : [];
    webhook = {
      githubComments: (raw.githubComments ?? existing?.webhook?.githubComments) === true,
      secret,
      rateLimitPerMin,
      filter: {
        headerEvent: String(rf.headerEvent || "").trim().slice(0, 120),
        pathEquals,
        containsLabel: String(rf.containsLabel || "").trim().slice(0, 120),
      },
    };
  }

  let event = null;
  if (kind === "event") {
    const raw = input.event || existing?.event || {};
    const rawTypes = Array.isArray(raw.eventTypes) ? raw.eventTypes : (raw.eventType ? [raw.eventType] : []);
    const eventTypes = [...new Set(rawTypes.map((t) => String(t || "").trim()).filter((t) => EVENT_TYPES.has(t)))];
    if (!eventTypes.length) throw bad("select at least one event type");
    event = {
      eventTypes,
      projectId: String(raw.projectId || "").trim().slice(0, 80),
      fromTriggerId: String(raw.fromTriggerId || "").trim().slice(0, 80),
      fromPlaybookId: String(raw.fromPlaybookId || "").trim().slice(0, 80),
      maxChainDepth: Math.round(clamp(raw.maxChainDepth ?? 5, 1, 10, 5)),
    };
  }

  const rawTarget = input.target || existing?.target || {};
  const targetType = String(rawTarget.type || "mission").trim().toLowerCase();
  if (!TARGET_TYPES.has(targetType)) throw bad("target.type must be mission or playbook");

  let target;
  if (targetType === "mission") {
    const mt = rawTarget.missionTemplate || {};
    const goal = String(mt.goal || "").trim();
    if (!goal) throw bad("mission goal is required");
    if (goal.length > 20000) throw bad("mission goal is too long (" + goal.length + " characters, limit 20000)");
    const policy = ["co_pilot", "guardrailed", "full_auto"].includes(mt.autonomyPolicy) ? mt.autonomyPolicy : "guardrailed";
    target = {
      type: "mission",
      missionTemplate: {
        title: String(mt.title || "").trim().slice(0, 100),
        goal,
        projectId: String(mt.projectId || "").trim().slice(0, 80),
        topologyId: String(mt.topologyId || "").trim().slice(0, 80),
        budgetCapUsd: Math.round(clamp(mt.budgetCapUsd ?? 15, 0.1, 10000, 15) * 100) / 100,
        maxTokens: mt.maxTokens != null && mt.maxTokens !== "" && Number(mt.maxTokens) > 0
          ? Math.round(clamp(mt.maxTokens, 1000, 1e9, 0))
          : null,
        maxCycles: Math.round(clamp(mt.maxCycles ?? 8, 1, 50, 8)),
        maxWorkers: Math.round(clamp(mt.maxWorkers ?? 5, 1, 12, 5)),
        autonomyPolicy: policy,
        requireIntegrationGate: mt.requireIntegrationGate !== false,
        reviewOnly: (mt.reviewOnly ?? existing?.target?.missionTemplate?.reviewOnly) === true,
      },
    };
  } else {
    const playbookId = String(rawTarget.playbookId || "").trim().slice(0, 80);
    if (!playbookId) throw bad("playbookId is required");
    const taskText = String(rawTarget.taskText || "").trim().slice(0, 4000);
    if (!taskText) throw bad("taskText is required");
    target = {
      type: "playbook",
      playbookId,
      taskText,
      projectId: String(rawTarget.projectId || "").trim().slice(0, 80),
      budgetCapUsd: rawTarget.budgetCapUsd != null && rawTarget.budgetCapUsd !== ""
        ? Math.round(clamp(rawTarget.budgetCapUsd, 0.1, 10000, 15) * 100) / 100
        : null,
    };
  }

  return { name, kind, enabled, concurrency, cooldownSec, approval, cron, webhook, event, target };
}

// Optional stamps for project automation templates. Ordinary triggers omit them.
// create() persists only the normalized trigger, so these three fields are copied
// explicitly. update() keeps a stamp already stored because it copies the existing row.
function templateStamp(input) {
  if (!input || typeof input !== "object") return {};
  const out = {};
  if (input.origin != null) {
    const origin = String(input.origin).trim().slice(0, 40);
    if (origin) out.origin = origin;
  }
  if (input.templateKey != null) {
    const templateKey = String(input.templateKey).trim().slice(0, 40);
    if (templateKey) out.templateKey = templateKey;
  }
  if (input.projectId != null) {
    const projectId = String(input.projectId).trim().slice(0, 80);
    if (projectId) out.projectId = projectId;
  }
  return out;
}

export function createTriggers({ memory = {}, missions = null, playbooks = null, projects = null, tickMs = 15000 } = {}) {
  // Optional hooks set by app.js: attention refresh and Telegram cards for pending approvals.
  let onApprovalChange = null;
  let approvalNotifier = null;
  let missionsRef = missions;
  let playbooksRef = playbooks;
  let projectsRef = projects;
  let timer = null;
  let prComments = null;

  // Per-trigger in-memory sliding window for webhook rate limiting (triggerId -> number[] timestamps)
  const rateWindows = new Map();
  // Per-trigger FIFO queue for concurrency === "queue"
  const queues = new Map();
  const QUEUE_META_KEY = "trigger_queues";
  let queuesLoaded = false;

  // The queue is mirrored to SQLite meta so queued webhook deliveries survive a restart.
  function loadQueues() {
    if (queuesLoaded) return;
    queuesLoaded = true;
    try {
      const row = db().prepare("SELECT value FROM meta WHERE key = ?").get(QUEUE_META_KEY);
      const saved = row?.value ? JSON.parse(row.value) : null;
      if (saved && typeof saved === "object") {
        for (const [id, items] of Object.entries(saved)) {
          if (Array.isArray(items) && items.length && !queues.has(id)) queues.set(id, items.slice(0, MAX_QUEUE_PER_TRIGGER));
        }
      }
    } catch {}
  }

  function saveQueues() {
    try {
      const obj = {};
      for (const [id, items] of queues) if (items.length) obj[id] = items;
      db().prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(QUEUE_META_KEY, JSON.stringify(obj));
    } catch {}
  }

  function drainAllQueues() {
    loadQueues();
    for (const id of [...queues.keys()]) {
      try { drainQueue(id); } catch {}
    }
  }

  function db() { return openDatabase(); }

  function publicBaseUrl() {
    return String(process.env.SWARM_PUBLIC_URL || "").replace(/\/+$/, "");
  }

  function envPaused() {
    return process.env.SWARM_TRIGGERS_PAUSED === "1" || process.env.SWARM_TRIGGERS_PAUSED === "true";
  }

  function storedPaused() {
    const row = db().prepare("SELECT value FROM meta WHERE key = 'triggers_paused'").get();
    return row?.value === "1" || row?.value === "true";
  }

  function isPaused() {
    return envPaused() || storedPaused();
  }

  function setPaused(paused) {
    const v = paused ? "1" : "0";
    db().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('triggers_paused', ?)").run(v);
    try { memory.sendAll?.({ type: "triggers_settings", paused: isPaused(), envPaused: envPaused() }); } catch {}
    return { paused: isPaused(), envPaused: envPaused(), storedPaused: storedPaused() };
  }

  function readAllRaw() {
    const rows = db().prepare("SELECT id, enabled, position, data FROM triggers ORDER BY position ASC, id ASC").all();
    return rows.map((r) => {
      const parsed = JSON.parse(r.data);
      return { ...parsed, id: r.id, enabled: r.enabled === 1 };
    });
  }

  function readOneRaw(id) {
    const row = db().prepare("SELECT id, enabled, position, data FROM triggers WHERE id = ?").get(String(id));
    if (!row) return null;
    const parsed = JSON.parse(row.data);
    return { ...parsed, id: row.id, enabled: row.enabled === 1 };
  }

  function writeTrigger(t, position = null) {
    const d = db();
    let pos = position;
    if (pos == null) {
      const existing = d.prepare("SELECT position FROM triggers WHERE id = ?").get(t.id);
      if (existing) pos = existing.position;
      else {
        const maxPos = d.prepare("SELECT COALESCE(MAX(position), -1) AS m FROM triggers").get()?.m ?? -1;
        pos = Number(maxPos) + 1;
      }
    }
    d.prepare("INSERT OR REPLACE INTO triggers (id, enabled, position, data) VALUES (?, ?, ?, ?)")
      .run(t.id, t.enabled ? 1 : 0, pos, JSON.stringify(t));
  }

  function appendRun(run) {
    const d = db();
    d.prepare("INSERT INTO trigger_runs (id, trigger_id, ts, status, data) VALUES (?, ?, ?, ?, ?)")
      .run(run.id, run.triggerId, run.ts, run.status, JSON.stringify(run));
    // Trim old runs per trigger to keep DB bounded
    // Pending approvals are never trimmed by later fires.
    d.prepare(
      "DELETE FROM trigger_runs WHERE trigger_id = ? AND status NOT IN ('waiting_approval', 'approving') AND id NOT IN (SELECT id FROM trigger_runs WHERE trigger_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?)"
    ).run(run.triggerId, run.triggerId, MAX_RUNS_PER_TRIGGER);
    try { memory.sendAll?.({ type: "trigger_run", run }); } catch {}
    return run;
  }

  function readRun(runId) {
    const row = db().prepare("SELECT data FROM trigger_runs WHERE id = ?").get(String(runId));
    return row ? JSON.parse(row.data) : null;
  }

  function updateRun(run) {
    db().prepare("UPDATE trigger_runs SET status = ?, data = ? WHERE id = ?").run(run.status, JSON.stringify(run), run.id);
    try { memory.sendAll?.({ type: "trigger_run", run }); } catch {}
    return run;
  }

  function notifyApprovalChange() {
    try { onApprovalChange?.(); } catch {}
  }

  function pendingRuns(triggerId = null) {
    const rows = triggerId
      ? db().prepare("SELECT data FROM trigger_runs WHERE trigger_id = ? AND status = 'waiting_approval' ORDER BY ts ASC, rowid ASC").all(String(triggerId))
      : db().prepare("SELECT data FROM trigger_runs WHERE status = 'waiting_approval' ORDER BY ts ASC, rowid ASC").all();
    return rows.map((r) => JSON.parse(r.data));
  }

  // Pending runs past their expiry become expired and never launch.
  function expirePending(now = Date.now()) {
    for (const run of pendingRuns()) {
      if (!run.expiresAt || new Date(run.expiresAt).getTime() > now) continue;
      settleApproval(readOneRaw(run.triggerId), run, "expired", "approval_expired");
    }
  }

  function settleApproval(trigger, run, status, reason, extra = {}) {
    const next = { ...run, ...extra, status, reason, decidedAt: nowIso() };
    const claimed = db().prepare("UPDATE trigger_runs SET status = ?, data = ? WHERE id = ? AND status = 'waiting_approval'")
      .run(next.status, JSON.stringify(next), run.id);
    if (!claimed.changes) return readRun(run.id) || run;
    try { memory.sendAll?.({ type: "trigger_run", run: next }); } catch {}
    if (trigger) {
      trigger.lastResult = { status, reason, missionId: next.missionId || null, pipelineRunId: next.pipelineRunId || null, at: next.decidedAt };
      trigger.updatedAt = nowIso();
      writeTrigger(trigger);
      try { memory.sendAll?.({ type: "trigger", trigger: stripSecret(trigger) }); } catch {}
      if (run.githubComment && trigger.webhook?.githubComments === true && prComments?.recordApproval) {
        prComments.recordApproval(trigger, next, run.approvalPayload || null);
      }
    }
    notifyApprovalChange();
    try { approvalNotifier?.resolved?.(trigger, next); } catch {}
    setTimeout(() => { try { drainQueue(run.triggerId); } catch {} }, 50).unref?.();
    return next;
  }

  // Same trigger + same PR (or same source mission/pipeline, same day for cron, or same webhook body) is one pending request.
  function approvalDedupeKey(trigger, { payload = null, event = null } = {}) {
    const pr = payload?.pull_request?.number ?? payload?.number ?? payload?.issue?.number;
    if (pr != null && pr !== "") return "pr:" + String(pr);
    const src = event?.mission?.id || event?.pipeline?.id;
    if (src) return "event:" + String(src);
    if (trigger.kind !== "cron") {
      return "payload:" + crypto.createHash("sha256").update(JSON.stringify(payload ?? event ?? null)).digest("hex");
    }
    return "date:" + formatZonedDate(new Date(), trigger.cron?.tz || DEFAULT_TZ);
  }

  function decorate(t) {
    const out = { ...t };
    if (t.kind === "cron" && t.cron?.expr) {
      try {
        const tz = t.cron.tz || DEFAULT_TZ;
        out.cronHuman = describeCron(t.cron.expr, tz);
        out.nextRuns = nextCronTimes(t.cron.expr, tz, 5);
        out.nextRunAt = out.nextRuns[0]?.iso || null;
      } catch {
        out.cronHuman = "";
        out.nextRuns = [];
        out.nextRunAt = null;
      }
    }
    loadQueues();
    out.queueLength = (queues.get(t.id) || []).length;
    return out;
  }

  // The HMAC secret stays in storage. Callers see it only from create and rotate.
  function stripSecret(t) {
    const out = decorate(t);
    if (out.webhook && typeof out.webhook === "object") {
      const webhook = { ...out.webhook };
      delete webhook.secret;
      out.webhook = webhook;
    }
    return out;
  }

  function list() {
    return readAllRaw().map(stripSecret);
  }

  function get(id) {
    const t = readOneRaw(id);
    if (!t) throw bad("trigger not found", 404);
    return stripSecret(t);
  }

  function create(input = {}) {
    const norm = normalizeTriggerInput(input, null);
    if (norm.target.type === "playbook" && playbooksRef) {
      try { playbooksRef.get(norm.target.playbookId); } catch { throw bad("unknown playbook: " + norm.target.playbookId); }
    }
    const now = nowIso();
    const t = {
      id: uid("trg"),
      ...norm,
      ...templateStamp(input),
      lastScheduledSlot: null,
      lastFiredAt: null,
      lastResult: null,
      fireCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    writeTrigger(t);
    const full = decorate(t);
    try { memory.sendAll?.({ type: "trigger", trigger: stripSecret(t) }); } catch {}
    return full;
  }

  function update(id, input = {}) {
    const existing = readOneRaw(id);
    if (!existing) throw bad("trigger not found", 404);
    const norm = normalizeTriggerInput(input, existing);
    if (norm.target.type === "playbook" && playbooksRef) {
      try { playbooksRef.get(norm.target.playbookId); } catch { throw bad("unknown playbook: " + norm.target.playbookId); }
    }
    const updated = {
      ...existing,
      ...norm,
      updatedAt: nowIso(),
    };
    writeTrigger(updated);
    try { memory.sendAll?.({ type: "trigger", trigger: stripSecret(updated) }); } catch {}
    return stripSecret(updated);
  }

  function remove(id) {
    const existing = readOneRaw(id);
    if (!existing) throw bad("trigger not found", 404);
    databaseTransaction(() => {
      db().prepare("DELETE FROM trigger_runs WHERE trigger_id = ?").run(String(id));
      db().prepare("DELETE FROM triggers WHERE id = ?").run(String(id));
    });
    queues.delete(String(id));
    saveQueues();
    notifyApprovalChange();
    rateWindows.delete(String(id));
    try { memory.sendAll?.({ type: "trigger_deleted", id: String(id) }); } catch {}
    return { removed: true, id: String(id) };
  }

  function rotateSecret(id) {
    const existing = readOneRaw(id);
    if (!existing) throw bad("trigger not found", 404);
    if (existing.kind !== "webhook") throw bad("only webhook triggers have a secret");
    existing.webhook = { ...(existing.webhook || {}), secret: genSecret() };
    existing.updatedAt = nowIso();
    writeTrigger(existing);
    const full = decorate(existing);
    try { memory.sendAll?.({ type: "trigger", trigger: stripSecret(existing) }); } catch {}
    return full;
  }

  function listRuns(triggerId, limit = 50) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = triggerId
      ? db().prepare("SELECT data FROM trigger_runs WHERE trigger_id = ? ORDER BY ts DESC, rowid DESC LIMIT ?").all(String(triggerId), cap)
      : db().prepare("SELECT data FROM trigger_runs ORDER BY ts DESC, rowid DESC LIMIT ?").all(cap);
    return rows.map((r) => JSON.parse(r.data));
  }

  function hasActiveRunForTrigger(triggerId) {
    loadQueues();
    try {
      if (missionsRef && typeof missionsRef.list === "function") {
        const ms = missionsRef.list({ includeArchived: false });
        if (ms.some((m) => m.triggerId === triggerId && ACTIVE_MISSION.has(m.status)
          // A read-only review parked for a human must not block later reviews.
          && !(m.reviewOnly === true && m.status === "waiting_human"))) return true;
      }
    } catch {}
    try {
      if (playbooksRef && typeof playbooksRef.listRuns === "function") {
        const res = playbooksRef.listRuns(100);
        const runs = Array.isArray(res) ? res : (Array.isArray(res?.runs) ? res.runs : []);
        if (runs.some((r) => r.triggerId === triggerId && ACTIVE_PIPELINE.has(r.status))) return true;
      }
    } catch {}
    return false;
  }

  function buildTemplateContext(trigger, { payload = null, event = null } = {}) {
    const tz = trigger.cron?.tz || DEFAULT_TZ;
    const now = new Date();
    return {
      date: formatZonedDate(now, tz),
      datetime: now.toISOString(),
      trigger: { id: trigger.id, name: trigger.name, kind: trigger.kind },
      payload: payload && typeof payload === "object" ? payload : {},
      event: event && typeof event === "object" ? event : {},
    };
  }

  function recordResult(trigger, run) {
    trigger.lastResult = {
      status: run.status,
      reason: run.reason || null,
      missionId: run.missionId || null,
      pipelineRunId: run.pipelineRunId || null,
      at: run.ts,
    };
    if (run.status === "fired") {
      trigger.lastFiredAt = run.ts;
      trigger.fireCount = Number(trigger.fireCount || 0) + 1;
    }
    trigger.updatedAt = nowIso();
    writeTrigger(trigger);
    appendRun(run);
    try { memory.sendAll?.({ type: "trigger", trigger: stripSecret(trigger) }); } catch {}
    return run;
  }

  function executeTrigger(trigger, options = {}) {
    const run = executeTriggerInner(trigger, options);
    if (prComments && options.githubComment && trigger.webhook?.githubComments === true) {
      if (run.status === "waiting_approval" && prComments.recordApproval) prComments.recordApproval(trigger, run, options.payload);
      else if (!(run.status === "skipped" && run.reason === "approval_pending")) prComments.record(trigger, run, options.payload, options.delivery || "");
    }
    return run;
  }

  function executeTriggerInner(trigger, {
    fireKind = trigger.kind,
    payload = null,
    event = null,
    chainDepth = 0,
    chainIds = [],
    sourceEvent = null,
    ignoreGuards = false,
    githubComment = false,
    delivery = "",
    approvedLaunch = null,
    runId = null,
  } = {}) {
    const ts = nowIso();
    const baseRun = {
      id: runId || uid("trun"),
      triggerId: trigger.id,
      triggerName: trigger.name,
      kind: fireKind,
      status: "fired",
      reason: null,
      missionId: null,
      pipelineRunId: null,
      chainDepth,
      chainIds,
      sourceEvent,
      ts,
    };

    if (!ignoreGuards) {
      if (isPaused()) {
        return recordResult(trigger, { ...baseRun, status: "skipped", reason: "paused" });
      }
      if (!trigger.enabled) {
        return recordResult(trigger, { ...baseRun, status: "skipped", reason: "disabled" });
      }
      if (trigger.cooldownSec > 0 && trigger.lastFiredAt) {
        const elapsedSec = (Date.now() - new Date(trigger.lastFiredAt).getTime()) / 1000;
        if (elapsedSec < trigger.cooldownSec) {
          return recordResult(trigger, { ...baseRun, status: "skipped", reason: "cooldown" });
        }
      }
      expirePending();
      // A run waiting for approval occupies the trigger like an active run.
      const pendingHere = trigger.approval?.required ? pendingRuns(trigger.id) : [];
      if (pendingHere.length) {
        const key = approvalDedupeKey(trigger, { payload, event });
        if (pendingHere.some((r) => r.dedupeKey === key)) {
          return recordResult(trigger, { ...baseRun, status: "skipped", reason: "approval_pending" });
        }
      }
      if (trigger.concurrency !== "allow" && (hasActiveRunForTrigger(trigger.id) || pendingHere.length)) {
        if (trigger.concurrency === "queue") {
          const q = queues.get(trigger.id) || [];
          if (q.length >= MAX_QUEUE_PER_TRIGGER) {
            return recordResult(trigger, { ...baseRun, status: "skipped", reason: "queue_full" });
          }
          q.push({ fireKind, payload, event, chainDepth, chainIds, sourceEvent, githubComment, delivery });
          queues.set(trigger.id, q);
          saveQueues();
          return recordResult(trigger, { ...baseRun, status: "queued", reason: "concurrency_queue" });
        }
        return recordResult(trigger, { ...baseRun, status: "skipped", reason: "concurrency_skip" });
      }
    }

    const ctx = buildTemplateContext(trigger, { payload, event });
    const nextChainDepth = chainDepth + 1;
    const nextChainIds = [...chainIds, trigger.id];
    const triggerMeta = {
      triggerId: trigger.id,
      triggerRunId: baseRun.id,
      triggerChainDepth: nextChainDepth,
      triggerChainIds: nextChainIds,
    };

    // Approval gate: render the target now and hold it until a human approves.
    // "Fire now" is already a human action, so manual fires launch directly.
    if (!approvedLaunch && fireKind !== "manual" && trigger.approval?.required) {
      return holdForApproval(trigger, baseRun, ctx, triggerMeta, { payload, event, githubComment, delivery });
    }

    try {
      if ((approvedLaunch ? approvedLaunch.type : trigger.target.type) === "mission") {
        if (!missionsRef || typeof missionsRef.create !== "function") {
          throw new Error("missions engine unavailable");
        }
        const mt = approvedLaunch ? approvedLaunch : (trigger.target.missionTemplate || {});
        const goal = approvedLaunch ? approvedLaunch.goal : renderTemplate(mt.goal || "", ctx).trim();
        const projectId = approvedLaunch ? approvedLaunch.projectId : resolveMissionProjectId(mt, payload);
        if (!goal) throw new Error("rendered mission goal is empty");
        const title = approvedLaunch ? approvedLaunch.title : renderTemplate(mt.title || trigger.name, ctx).trim().slice(0, 100);
        const created = missionsRef.create({
          title,
          goal,
          projectIds: projectId ? [projectId] : [],
          topologyId: mt.topologyId || null,
          budgetCapUsd: mt.budgetCapUsd,
          maxTokens: mt.maxTokens,
          maxCycles: mt.maxCycles,
          maxWorkers: mt.maxWorkers,
          autonomyPolicy: mt.autonomyPolicy,
          requireIntegrationGate: mt.requireIntegrationGate !== false,
          reviewOnly: mt.reviewOnly === true,
          ...(approvedLaunch?.triggerMeta || triggerMeta),
        });
        if (approvedLaunch) return finishApproved(trigger, baseRun, { missionId: created.id });
        return recordResult(trigger, { ...baseRun, status: "fired", missionId: created.id });
      } else {
        if (!playbooksRef || typeof playbooksRef.start !== "function") {
          throw new Error("playbooks engine unavailable");
        }
        const task = approvedLaunch ? approvedLaunch.task : renderTemplate(trigger.target.taskText || "", ctx).trim();
        if (!task) throw new Error("rendered playbook task is empty");
        const started = playbooksRef.start(approvedLaunch ? approvedLaunch.playbookId : trigger.target.playbookId, {
          task,
          projectId: approvedLaunch ? (approvedLaunch.projectId || undefined) : (trigger.target.projectId || undefined),
          budgetCapUsd: approvedLaunch ? (approvedLaunch.budgetCapUsd ?? undefined) : (trigger.target.budgetCapUsd != null ? trigger.target.budgetCapUsd : undefined),
          ...(approvedLaunch?.triggerMeta || triggerMeta),
        });
        if (approvedLaunch) return finishApproved(trigger, baseRun, { pipelineRunId: started.id });
        return recordResult(trigger, { ...baseRun, status: "fired", pipelineRunId: started.id });
      }
    } catch (e) {
      if (approvedLaunch) return finishApproved(trigger, baseRun, { status: "error", reason: String(e?.message || e).slice(0, 300) });
      return recordResult(trigger, { ...baseRun, status: "error", reason: String(e?.message || e).slice(0, 300) });
    }
  }

  function finishApproved(trigger, baseRun, patch) {
    const prev = readRun(baseRun.id) || baseRun;
    const next = { ...prev, status: "fired", reason: null, missionId: null, pipelineRunId: null, ...patch, launchedAt: nowIso() };
    if (next.status === "fired") {
      trigger.fireCount = Number(trigger.fireCount || 0) + 1;
    }
    trigger.lastResult = { status: next.status, reason: next.reason || null, missionId: next.missionId || null, pipelineRunId: next.pipelineRunId || null, at: next.launchedAt };
    trigger.updatedAt = nowIso();
    writeTrigger(trigger);
    updateRun(next);
    try { memory.sendAll?.({ type: "trigger", trigger: stripSecret(trigger) }); } catch {}
    notifyApprovalChange();
    if (next.githubComment && trigger.webhook?.githubComments === true && prComments) {
      prComments.record(trigger, next, next.approvalPayload || null, "");
    }
    try { approvalNotifier?.resolved?.(trigger, next); } catch {}
    setTimeout(() => { try { drainQueue(trigger.id); } catch {} }, 50).unref?.();
    return next;
  }

  function holdForApproval(trigger, baseRun, ctx, triggerMeta, { payload, event, githubComment, delivery }) {
    let launch;
    try {
      if (trigger.target.type === "mission") {
        const mt = trigger.target.missionTemplate || {};
        const goal = renderTemplate(mt.goal || "", ctx).trim();
        if (!goal) throw new Error("rendered mission goal is empty");
        launch = {
          type: "mission",
          title: renderTemplate(mt.title || trigger.name, ctx).trim().slice(0, 100),
          goal,
          projectId: resolveMissionProjectId(mt, payload),
          topologyId: mt.topologyId || null,
          budgetCapUsd: mt.budgetCapUsd,
          maxTokens: mt.maxTokens,
          maxCycles: mt.maxCycles,
          maxWorkers: mt.maxWorkers,
          autonomyPolicy: mt.autonomyPolicy,
          requireIntegrationGate: mt.requireIntegrationGate !== false,
          reviewOnly: mt.reviewOnly === true,
        };
      } else {
        const task = renderTemplate(trigger.target.taskText || "", ctx).trim();
        if (!task) throw new Error("rendered playbook task is empty");
        launch = { type: "playbook", playbookId: trigger.target.playbookId, task, projectId: trigger.target.projectId || "", budgetCapUsd: trigger.target.budgetCapUsd != null ? trigger.target.budgetCapUsd : null };
      }
    } catch (e) {
      return recordResult(trigger, { ...baseRun, status: "error", reason: String(e?.message || e).slice(0, 300) });
    }
    const hours = Number(trigger.approval?.expiresHours) || 24;
    const summary = launch.type === "mission" ? launch.goal : launch.task;
    const run = {
      ...baseRun,
      status: "waiting_approval",
      reason: "approval_required",
      dedupeKey: approvalDedupeKey(trigger, { payload, event }),
      expiresAt: new Date(Date.now() + hours * 3600000).toISOString(),
      target: {
        type: launch.type,
        title: launch.type === "mission" ? launch.title : (trigger.name || ""),
        summary: String(summary || "").slice(0, 600),
        projectId: launch.projectId || null,
        playbookId: launch.playbookId || null,
      },
      launch: { ...launch, triggerMeta },
      githubComment: Boolean(githubComment),
      approvalPayload: githubComment && payload ? payload : null,
      delivery: delivery || "",
    };
    // Cooldown counts from the moment the trigger fired, not from the approval.
    trigger.lastFiredAt = baseRun.ts;
    const saved = recordResult(trigger, run);
    notifyApprovalChange();
    try { approvalNotifier?.pending?.(stripSecret(trigger), saved); } catch {}
    return saved;
  }

  function approveRun(triggerId, runId, { actor = "dashboard" } = {}) {
    expirePending();
    const trigger = readOneRaw(triggerId);
    if (!trigger) throw bad("trigger not found", 404);
    const run = readRun(runId);
    if (!run || run.triggerId !== String(triggerId)) throw bad("trigger run not found", 404);
    if (run.status !== "waiting_approval") {
      // Idempotent: a second approve returns the earlier decision without launching again.
      if (["fired", "error", "approving"].includes(run.status) && run.approvedAt) return { run, launched: false, trigger: get(triggerId) };
      throw bad("run is " + run.status + ", not waiting for approval", 409);
    }
    // Claim the run before launching so concurrent approvals cannot launch twice.
    const claimed = { ...run, status: "approving", approvedAt: nowIso(), approvedBy: String(actor || "dashboard").slice(0, 40) };
    const res = db().prepare("UPDATE trigger_runs SET status = 'approving', data = ? WHERE id = ? AND status = 'waiting_approval'")
      .run(JSON.stringify(claimed), run.id);
    if (!res.changes) {
      const cur = readRun(runId);
      return { run: cur, launched: false, trigger: get(triggerId) };
    }
    const launch = run.launch || {};
    const meta = launch.triggerMeta || {};
    const out = executeTriggerInner(trigger, {
      fireKind: run.kind,
      chainDepth: Number(meta.triggerChainDepth || 1) - 1,
      chainIds: Array.isArray(meta.triggerChainIds) ? meta.triggerChainIds.slice(0, -1) : [],
      sourceEvent: run.sourceEvent,
      ignoreGuards: true,
      approvedLaunch: launch,
      runId: run.id,
      payload: run.approvalPayload || null,
    });
    return { run: out, launched: out.status === "fired", trigger: get(triggerId) };
  }

  function rejectRun(triggerId, runId, { actor = "dashboard" } = {}) {
    expirePending();
    const trigger = readOneRaw(triggerId);
    if (!trigger) throw bad("trigger not found", 404);
    const run = readRun(runId);
    if (!run || run.triggerId !== String(triggerId)) throw bad("trigger run not found", 404);
    if (run.status === "rejected") return { run, trigger: get(triggerId) };
    if (run.status !== "waiting_approval") throw bad("run is " + run.status + ", not waiting for approval", 409);
    const next = settleApproval(trigger, { ...run, rejectedBy: String(actor || "dashboard").slice(0, 40) }, "rejected", "approval_rejected");
    if (next.status !== "rejected") throw bad("run is " + next.status + ", not waiting for approval", 409);
    return { run: next, trigger: get(triggerId) };
  }

  function listPendingApprovals() {
    expirePending();
    const names = new Map(readAllRaw().map((t) => [t.id, t]));
    return pendingRuns().filter((r) => names.has(r.triggerId)).map((r) => ({
      id: r.id,
      triggerId: r.triggerId,
      triggerName: names.get(r.triggerId)?.name || r.triggerName,
      kind: r.kind,
      sourceEvent: r.sourceEvent || null,
      targetType: r.target?.type || "mission",
      title: r.target?.title || "",
      summary: r.target?.summary || "",
      projectId: r.target?.projectId || null,
      since: r.ts,
      expiresAt: r.expiresAt || null,
    }));
  }

  // Mission project for a trigger fire. The template's project wins while it still exists.
  // A template without a project, or one whose project was deleted, falls back to the
  // single Swarm project whose repo slug matches the webhook repository.
  function resolveMissionProjectId(mt, payload) {
    const configured = String(mt?.projectId || "").trim();
    const repo = typeof payload?.repository?.full_name === "string" ? payload.repository.full_name.trim().toLowerCase() : "";
    let list = null;
    if (projectsRef && typeof projectsRef.list === "function") {
      try { list = projectsRef.list() || []; } catch { list = null; }
    }
    if (configured && (!list || list.some((p) => p && String(p.id) === configured))) return configured;
    if (!repo || !list) return configured;
    const hits = list.filter((p) => (p?.repos || []).some((r) => r?.slug && String(r.slug).trim().toLowerCase() === repo));
    return hits.length === 1 ? String(hits[0].id) : configured;
  }

  function fireManual(id, body = {}) {
    const t = readOneRaw(id);
    if (!t) throw bad("trigger not found", 404);
    const payload = body && typeof body.payload === "object" ? body.payload : null;
    const run = executeTrigger(t, {
      fireKind: "manual",
      payload,
      sourceEvent: "manual",
      ignoreGuards: true,
    });
    return { run, trigger: get(id) };
  }

  function checkRateLimit(trigger) {
    const limit = trigger.webhook?.rateLimitPerMin || 30;
    const now = Date.now();
    const cutoff = now - 60000;
    const arr = (rateWindows.get(trigger.id) || []).filter((ts) => ts > cutoff);
    if (arr.length >= limit) {
      rateWindows.set(trigger.id, arr);
      const retryAfter = Math.max(1, Math.ceil((arr[0] + 60000 - now) / 1000));
      return { allowed: false, retryAfter };
    }
    arr.push(now);
    rateWindows.set(trigger.id, arr);
    return { allowed: true };
  }

  function handleWebhook(triggerId, { rawBody, headers = {} }) {
    const t = readOneRaw(triggerId);
    if (!t || t.kind !== "webhook") throw bad("webhook trigger not found", 404);
    if (!verifyWebhookSignature(t.webhook?.secret, rawBody, headers)) {
      throw bad("invalid webhook signature", 401);
    }
    const rl = checkRateLimit(t);
    if (!rl.allowed) {
      const e = bad("rate limit exceeded", 429);
      e.retryAfter = rl.retryAfter;
      throw e;
    }
    let payload = {};
    const text = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8").trim() : String(rawBody || "").trim();
    if (text) {
      try { payload = JSON.parse(text); }
      catch { throw bad("invalid JSON body", 400); }
    }
    const filterRes = matchWebhookFilter(t.webhook?.filter, payload, headers);
    if (!filterRes.matched) {
      return { ok: true, status: "ignored", reason: filterRes.reason };
    }
    const eventHeader = headers["x-github-event"] || headers["x-swarm-event"] || "webhook";
    const run = executeTrigger(t, {
      fireKind: "webhook",
      payload,
      sourceEvent: String(eventHeader).slice(0, 80),
      githubComment: t.webhook?.githubComments === true && String(headers["x-github-event"] || "").toLowerCase() === "pull_request"
        && COMMENT_ACTIONS.has(String(payload?.action || "").toLowerCase()),
      delivery: String(headers["x-github-delivery"] || "").slice(0, 120),
    });
    return { ok: true, status: run.status, reason: run.reason, run };
  }

  function drainQueue(triggerId) {
    if (!triggerId) return;
    loadQueues();
    const q = queues.get(triggerId);
    if (!q || !q.length) return;
    if (isPaused()) return;
    const t = readOneRaw(triggerId);
    if (!t || !t.enabled) return;
    if (hasActiveRunForTrigger(triggerId)) return;
    if (t.concurrency !== "allow" && pendingRuns(triggerId).length) return;
    const next = q.shift();
    if (!q.length) queues.delete(triggerId);
    // Persist before starting so a crash mid-start cannot replay the same delivery.
    saveQueues();
    executeTrigger(t, next);
  }

  function onMissionSettled(mission) {
    const triggerId = mission?.triggerId || null;
    if (!triggerId) return;
    setTimeout(() => drainQueue(triggerId), 50).unref?.();
  }

  function onInternalEvent(eventType, info = {}) {
    if (!EVENT_TYPES.has(eventType)) return [];
    // First, if this event means a triggered mission or pipeline finished, drain its queue.
    const finishedTriggerId = info.mission?.triggerId || info.pipeline?.triggerId || null;
    if (finishedTriggerId && eventType !== "mission.pr_ready") {
      setTimeout(() => drainQueue(finishedTriggerId), 50).unref?.();
    }

    const sourceChainDepth = Number(info.mission?.triggerChainDepth ?? info.pipeline?.triggerChainDepth ?? 0) || 0;
    const sourceChainIds = Array.isArray(info.mission?.triggerChainIds)
      ? info.mission.triggerChainIds
      : (Array.isArray(info.pipeline?.triggerChainIds) ? info.pipeline.triggerChainIds : []);
    const sourceTriggerId = info.mission?.triggerId || info.pipeline?.triggerId || "";
    const sourcePlaybookId = info.pipeline?.playbookId || "";
    const sourceProjectIds = Array.isArray(info.mission?.projectIds)
      ? info.mission.projectIds
      : (info.pipeline?.projectId ? [info.pipeline.projectId] : []);

    const baseUrl = publicBaseUrl();
    const missionCtx = info.mission ? {
      id: info.mission.id,
      title: info.mission.title || "",
      status: info.mission.status || "",
      result: info.mission.result || "",
      summary: info.mission.summary || "",
      prUrl: info.mission.prUrl || "",
      reportUrl: (baseUrl ? baseUrl : "") + "/api/artifacts/rep_" + info.mission.id + "/download",
      projectIds: sourceProjectIds,
    } : null;

    const pipelineCtx = info.pipeline ? {
      id: info.pipeline.id,
      playbookId: info.pipeline.playbookId || "",
      playbookName: info.pipeline.playbookName || "",
      status: info.pipeline.status || "",
      task: info.pipeline.task || "",
      projectId: info.pipeline.projectId || "",
    } : null;

    const eventPayload = {
      type: eventType,
      mission: missionCtx,
      pipeline: pipelineCtx,
    };

    const all = readAllRaw();
    const results = [];
    for (const t of all) {
      if (t.kind !== "event" || !t.enabled) continue;
      const evCfg = t.event || {};
      if (!Array.isArray(evCfg.eventTypes) || !evCfg.eventTypes.includes(eventType)) continue;
      if (evCfg.projectId && !sourceProjectIds.includes(evCfg.projectId)) continue;
      if (evCfg.fromTriggerId && sourceTriggerId !== evCfg.fromTriggerId) continue;
      if (evCfg.fromPlaybookId && sourcePlaybookId !== evCfg.fromPlaybookId) continue;

      // Loop guard: cycle detection + max chain depth
      if (sourceChainIds.includes(t.id)) {
        const run = recordResult(t, {
          id: uid("trun"),
          triggerId: t.id,
          triggerName: t.name,
          kind: "event",
          status: "skipped",
          reason: "loop_guard:cycle",
          missionId: null,
          pipelineRunId: null,
          chainDepth: sourceChainDepth,
          chainIds: sourceChainIds,
          sourceEvent: eventType,
          ts: nowIso(),
        });
        results.push(run);
        continue;
      }
      const maxDepth = Number(evCfg.maxChainDepth || 5);
      if (sourceChainDepth >= maxDepth) {
        const run = recordResult(t, {
          id: uid("trun"),
          triggerId: t.id,
          triggerName: t.name,
          kind: "event",
          status: "skipped",
          reason: "loop_guard:max_depth",
          missionId: null,
          pipelineRunId: null,
          chainDepth: sourceChainDepth,
          chainIds: sourceChainIds,
          sourceEvent: eventType,
          ts: nowIso(),
        });
        results.push(run);
        continue;
      }

      const run = executeTrigger(t, {
        fireKind: "event",
        event: eventPayload,
        chainDepth: sourceChainDepth,
        chainIds: sourceChainIds,
        sourceEvent: eventType + (missionCtx ? ":" + missionCtx.id : pipelineCtx ? ":" + pipelineCtx.id : ""),
      });
      results.push(run);
    }
    return results;
  }

  function tickCron(now = new Date()) {
    if (isPaused()) return [];
    const slotMs = Math.floor(now.getTime() / 60000) * 60000;
    const slotDate = new Date(slotMs);
    const all = readAllRaw();
    const fired = [];
    for (const t of all) {
      if (t.kind !== "cron" || !t.enabled || !t.cron?.expr) continue;
      if (t.lastScheduledSlot != null && Number(t.lastScheduledSlot) >= slotMs) continue;
      let parsed;
      try { parsed = parseCron(t.cron.expr); } catch { continue; }
      const tz = t.cron.tz || DEFAULT_TZ;
      if (!matchesCron(parsed, slotDate, tz)) continue;
      // Persist lastScheduledSlot BEFORE launching so a restart never double-fires this minute.
      t.lastScheduledSlot = slotMs;
      writeTrigger(t);
      const run = executeTrigger(t, {
        fireKind: "cron",
        sourceEvent: "cron:" + t.cron.expr + "@" + slotDate.toISOString().slice(0, 16),
      });
      fired.push(run);
    }
    return fired;
  }


function storedMission(id) {
  if (!id) return null;
  openDatabase();
  const raw = readJson("missions.json", []);
  const hot = Array.isArray(raw) ? raw.find((m) => m && m.id === id) : null;
  if (hot) return hot;
  return readMissionArchive().find((m) => m && m.id === id) || null;
}

  prComments = createPrReviewComments({
    db,
    projects: { get: (id) => projectsRef?.get(id) },
    missions: {
      get: (id) => {
        // Another server process can share this database during a deploy.
        // The in-memory mission cache does not see missions that process created,
        // so comment state is read from storage.
        const stored = storedMission(id);
        if (stored) return stored;
        return missionsRef.get(id);
      },
    },
    getTriggers: readAllRaw,
    getNodes: () => memory.listCommentNodes?.() || [],
  });

  function boot() {
    if (timer) return;
    prComments.start();
    // Initial check shortly after boot (respects lastScheduledSlot so restarts don't double-fire).
    setTimeout(() => { try { tickCron(); } catch {} }, 1500).unref?.();
    // Resume queues persisted before a restart, and sweep queues whose mission ended while down.
    setTimeout(() => { try { drainAllQueues(); } catch {} }, 2500).unref?.();
    timer = setInterval(() => { try { tickCron(); drainAllQueues(); expirePending(); } catch {} }, Math.max(2000, tickMs));
    timer.unref?.();
  }

  function stop() {
    prComments?.stop();
    if (timer) { clearInterval(timer); timer = null; }
  }

  return {
    list,
    get,
    create,
    update,
    remove,
    rotateSecret,
    listRuns,
    fireManual,
    handleWebhook,
    onInternalEvent,
    onMissionSettled,
    tickCron,
    boot,
    stop,
    isPaused,
    envPaused,
    setPaused,
    publicBaseUrl,
    setMissions: (m) => { missionsRef = m; },
    setPlaybooks: (p) => { playbooksRef = p; },
    setProjects: (p) => { projectsRef = p; },
    approveRun,
    rejectRun,
    listPendingApprovals,
    expirePending,
    setApprovalHooks: ({ onChange = null, notifier = null } = {}) => {
      if (onChange) onApprovalChange = onChange;
      if (notifier) approvalNotifier = notifier;
    },
  };
}

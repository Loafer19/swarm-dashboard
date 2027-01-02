// Optional server-side GitHub comments for PR review triggers.
import { spawn } from "node:child_process";
import { buildAgentEnv } from "./agent-env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "./data-dir.js";
import { extractReview } from "./review-report.js";
import { workerBaseType } from "./roles.js";

export const REVIEW_STATUS_CONTEXT = "Swarm / review";

const KEY = "pr_review_comments";
const MAX_LEN = 6000;
const HIDDEN = "[приховано]";
const ACTIVE = new Set(["running", "waiting_human", "queued", "starting", "pending"]);

const escRe = (s) => String(s).replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");
const clip = (s, n) => {
  const t = String(s || "");
  return t.length > n ? t.slice(0, Math.max(0, n - 1)).trimEnd() + "…" : t;
};

export function resolvePr(trigger, payload, projects) {
  if (!payload?.pull_request || typeof payload.pull_request !== "object") return null;
  const projectId = trigger.target?.type === "mission" ? trigger.target.missionTemplate?.projectId : null;
  if (!projectId || !projects) return null;
  const repo = payload.repository?.full_name;
  if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return null;
  if (repo.split("/").some((p) => p === "." || p === "..")) return null;
  const a = payload.pull_request.number;
  const b = payload.number;
  const num = a ?? b;
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  if (a != null && b != null && a !== b) return null;
  const base = payload.pull_request.base?.repo?.full_name;
  if (base != null && String(base).toLowerCase() !== repo.toLowerCase()) return null;
  try {
    const match = (projects.get(projectId)?.repos || []).find((r) => r?.slug && String(r.slug).toLowerCase() === repo.toLowerCase());
    return match ? { repo: String(match.slug), number: num, projectId } : null;
  } catch {
    return null;
  }
}

const GENERIC = new Set(["true", "false", "yes", "none", "null", "auto", "production", "development", "test", "node", "root", "local", "main", "default"]);

export function redactPublic(text, { env = process.env, secrets = [], hosts = [], paths = [] } = {}) {
  let s = String(text ?? "").replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/&#(?:x0*40|0*64);?|&commat;|＠/gi, "@")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, HIDDEN);

  const exact = new Set();
  for (const [k, raw] of Object.entries(env || {})) {
    const v = String(raw ?? "");
    if (!v) continue;
    if (k === "PATH") { for (const p of v.split(":")) if (p.length > 1) exact.add(p); continue; }
    const sensitive = /secret|token|passw|pwd|key|cookie|auth|credential|private|database|session/i.test(k);
    if (sensitive) {
      if (v.length >= 3) exact.add(v);
    } else if (v.length >= 4 && !GENERIC.has(v.toLowerCase())) {
      exact.add(v);
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
      try {
        const u = new URL(v);
        if (u.hostname) exact.add(u.hostname);
        if (u.password) exact.add(decodeURIComponent(u.password));
      } catch {}
    }
    for (const line of v.split("\n")) if (v.includes("\n") && line.trim().length >= 4) exact.add(line.trim());
  }
  for (const v of [...secrets, ...paths]) if (v && String(v).length > 1) exact.add(String(v));

  for (const v of [...exact].sort((a, b) => b.length - a.length)) {
    if (!s.includes(v)) continue;
    s = s.replace(new RegExp("(?<![\\p{L}\\p{N}_])" + escRe(v) + "(?![\\p{L}\\p{N}_])", "gu"), HIDDEN);
  }

  s = s
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{10,}|xox[a-zA-Z0-9-]{10,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{20,})/g, HIDDEN)
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/g, HIDDEN)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, HIDDEN)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 " + HIDDEN)
    .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|COOKIE|CREDENTIALS?)[A-Z0-9_]*)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1=" + HIDDEN);

  s = s.replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>"'\x60)]+/gi, (url) => {
    try {
      const u = new URL(url);
      if (u.protocol === "https:" && u.hostname === "github.com" && !u.username && !u.password && !u.search) return url;
    } catch {}
    return HIDDEN;
  });

  s = s
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, HIDDEN)
    .replace(/\[[0-9a-f]*:[0-9a-f:]+\](?::\d+)?|\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{0,4}\b|(?<![\w:])::1\b/gi, HIDDEN)
    .replace(/\b(?:localhost|(?:[a-z0-9-]+\.)+(?:local|internal|lan|localhost|home|corp|intranet|ts\.net|home\.arpa))(?::\d+)?\b/gi, HIDDEN)
    .replace(/(?<![\p{L}\p{N}_./-])[a-z][a-z0-9-]*:\d{2,5}\b/giu, HIDDEN)
    .replace(/[A-Za-z]:\\[^\s\x60"<>|]+/g, HIDDEN)
    .replace(/~\/[^\s\x60"<>)\]]*/g, HIDDEN)
    .replace(/(^|[^\p{L}\p{N}_./:\]])(\/{1,2}[^\s\x60"<>)\],;]+)/gmu, (m, pre, p) => pre + (/^\/(?:api\/[A-Za-z0-9_./-]*|healthz)$/.test(p) ? p : HIDDEN));

  s = s.replace(/\[приховано\]\/[^\s\x60"<>)\],;]+/g, HIDDEN);

  for (const n of [...new Set(hosts.filter(Boolean).map(String))].sort((a, b) => b.length - a.length)) {
    if (n.length < 3 || ["local", "auto"].includes(n.toLowerCase())) continue;
    s = s.replace(new RegExp("(?<![\\p{L}\\p{N}_])" + escRe(n) + "(?![\\p{L}\\p{N}_])", "giu"), HIDDEN);
  }

  return s.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/@/g, "@\u200b")
    .trim();
}

function findVerdict(text) {
  for (const raw of String(text || "").split("\n")) {
    const line = raw.replace(/[*_\x60#]/g, "").replace(/^[\s>*-]+/, "").trim()
      .replace(/^(?:(?:verdict|вердикт|review)\s*:\s*|PR\s*#\d+\s*[:—–-]\s*)+/i, "")
      .replace(/^(?:verdict|вердикт)\s*:\s*/i, "");
    if (/^(?:request(?:ed)?[ _-]+changes|changes[ _-]+requested|потрібні зміни|потребує змін)(?=$|[\s.!,:;—–-])/i.test(line)) return "Request changes";
    if (/^(?:approve[d]?|схвалено)(?=$|[\s.!,:;—–-])/i.test(line)) {
      if (/approve[d]?\s*(?:\/|or|або)\s*request/i.test(line)) continue;
      return "Approve";
    }
  }
  return null;
}

function extractBlockers(text) {
  const out = [];
  let inside = false;
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    const plain = line.replace(/^[#>*\s-]+/, "").replace(/\*\*|__/g, "");
    if (/^(?:non[- ]?blocking|optional|suggestions?|неблокуюч)/i.test(plain)) {
      if (inside) break;
      continue;
    }
    const head = /^(?:blockers?|blocking issues|блокери|блокуючі зауваження|блокуючі проблеми)\s*(?::|—|$)\s*/i.exec(plain);
    if (head) {
      if (inside && out.length) break;
      inside = true;
      const rest = plain.slice(head[0].length).trim().split(/\s+P[2-4]\s*:/i)[0].trim();
      if (rest && !/^(?:none|no blockers|немає|відсутні|n\/a|[-—])\.?$/i.test(rest)) out.push(rest);
      continue;
    }
    if (!inside || !line) continue;
    if (/^(?:[-*+]|\d+[.)])\s+/.test(line)) {
      const item = line.replace(/^(?:[-*+]|\d+[.)])\s+/, "");
      if (!/^(?:none|no blockers|немає|відсутні)\.?$/i.test(item)) out.push(item);
    } else if (out.length && /^\s{2,}/.test(raw)) {
      out[out.length - 1] += " " + line;
    } else break;
  }
  return [...new Set(out)];
}

// Same internal-host shapes the body redactor hides: loopback, private ranges, local names.
function isPublicHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h === "::1" || h === "0.0.0.0") return false;
  if (/^(?:127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(h)) return false;
  if (/^(?:f[cd][0-9a-f]{2}|fe80):/.test(h)) return false;
  if (!h.includes(".") && !h.includes(":")) return false;
  if (/(?:^|\.)(?:local|internal|lan|localhost|home|corp|intranet|ts\.net|home\.arpa)$/.test(h)) return false;
  return true;
}

export function markerFor(repo, number) {
  return "<!-- swarm-pr-review:" + String(repo).toLowerCase() + "#" + number + " -->";
}

export function renderComment(rec, mission, state, ctx = {}) {
  const red = (t) => redactPublic(t, ctx);
  let body;
  if (state === "started") {
    body = rec.previous ? "🔍 Рев'ю почалось повторно" : "🔍 Рев'ю почалось";
  } else if (state === "waiting") {
    body = "🟡 Рев'ю очікує на рішення в Swarm. Остаточного вердикту ще немає.";
  } else if (state === "waiting_approval") {
    body = "🟡 Рев'ю очікує підтвердження запуску в Swarm.";
  } else if (state === "rejected") {
    body = "⏹ Запуск рев'ю відхилено в Swarm. Остаточного вердикту немає.";
  } else if (state === "expired") {
    body = "⌛ Запит на рев'ю прострочено без підтвердження в Swarm. Остаточного вердикту немає.";
  } else if (state === "skipped") {
    const reasons = {
      cooldown: "діє затримка між запусками",
      concurrency_skip: "попередня місія ще виконується",
      queue_full: "черга переповнена",
      paused: "тригери призупинено",
      disabled: "тригер вимкнено",
    };
    body = "⏭ Рев'ю пропущено" + (reasons[rec.reason] ? ": " + reasons[rec.reason] : "") + ". Цей запуск не дав вердикту.";
  } else if (state === "deleted") {
    body = "⏹ Місію рев'ю видалено. Остаточного вердикту немає.";
  } else if (state === "stopped" || state === "cancelled") {
    body = "⏹ Рев'ю зупинено. Остаточного вердикту немає.";
  } else if (state === "budget_stopped") {
    body = "⛔ Рев'ю зупинено через вичерпання бюджету або ліміту токенів. Остаточного вердикту немає.";
  } else if (state === "failed" && mission?.review && mission.review.verdict === null) {
    body = "### ⚠️ Рев'ю без вердикту (Inconclusive)\n\nРецензент не надав однозначного вердикту Approve або Request changes. Остаточного вердикту немає.";
    if (mission.error) body += "\n\n**Причина:** " + clip(red(mission.error), 600);
  } else if (state === "done") {
    const worker = [...(mission?.workers || [])].reverse().find((w) => w.role === "reviewer" && ["succeeded", "completed", "done"].includes(w.status) && w.output);
    const summary = String(mission?.summary || "");
    const auto = /^Completed automatically: PR /.test(summary);
    const main = auto ? "" : red(summary);
    const result = auto ? "" : red(mission?.result || "");
    const work = red(worker?.output || "");
    let verdict = [main, result, work].map(findVerdict).find(Boolean) || null;
    let blockers = [];
    for (const src of [work, result, main]) {
      blockers = extractBlockers(src);
      if (blockers.length) break;
    }
    if (mission?.review?.verdict) {
      verdict = mission.review.verdict;
      blockers = (mission.review.blockers || []).map((b) => red(b));
    }
    const actual = reviewerVerdict(mission);
    if ((actual.verdict || rec.headSha) && actual.verdict !== verdict) {
      verdict = actual.verdict;
      blockers = (actual.blockerTexts || []).map((b) => red(b));
    }
    const label = verdict === "Approve" ? "✅ Схвалено (Approve)"
      : verdict === "Request changes" ? "🔁 Потрібні зміни (Request changes)"
      : "⚠️ Вердикт не визначено";
    let short = main || result.split("\n").filter(Boolean).slice(0, 3).join("\n");
    if (!short) {
      short = verdict === "Request changes"
        ? (blockers.length ? "Знайдено блокуючих зауважень: " + blockers.length + "." : "Рев'юер просить внести зміни.")
        : verdict === "Approve" ? "Рев'юер не виявив блокуючих зауважень."
        : "Місія завершилася без чіткого вердикту. Перевірте повний результат у Swarm.";
    }
    body = "### 🔍 Рев'ю завершено\n\n**Вердикт:** " + label
      + "\n\n**Блокуючі зауваження:**\n"
      + (blockers.length
        ? blockers.slice(0, 10).map((b) => "- " + clip(b.replace(/\n+/g, " "), 450)).join("\n")
        : verdict === "Approve" ? "Немає." : "Не вказано в результаті. Перевірте повний результат у Swarm.")
      + "\n\n**Коротко:**\n" + clip(short, 1000);
  } else {
    body = "❌ Рев'ю завершилося помилкою. Остаточного вердикту немає.";
    const err = mission?.error || rec.reason;
    if (err) body += "\n\nПричина: " + clip(red(err), 600);
  }

  if (rec.skippedNotice && (state === "started" || state === "waiting")) {
    body += "\n\nℹ️ Ще один запит на рев'ю цього PR було пропущено.";
  }
  let tail = "";
  if (rec.missionId) {
    const base = String((ctx.env || process.env).SWARM_PUBLIC_URL || "").replace(/\/+$/, "");
    let valid = false;
    try {
      const u = new URL(base);
      valid = ["http:", "https:"].includes(u.protocol) && !u.username && !u.password && isPublicHost(u.hostname);
    } catch {}
    const id = encodeURIComponent(rec.missionId);
    tail += "\n\n" + (valid ? "[Відкрити місію в Swarm](" + base + "/?view=missions&mission=" + id + ")" : "Місія: " + id);
  }
  tail += "\n\n" + markerFor(rec.repo, rec.number);
  return clip(body, MAX_LEN - tail.length) + tail;
}


// GitHub commit status for the review, bound to the head SHA the review was requested for.
export function headShaOf(payload) {
  const sha = String(payload?.pull_request?.head?.sha || "").trim().toLowerCase();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

const REVIEW_DONE = new Set(["succeeded", "completed", "done"]);
const isReviewer = (w) => Boolean(w) && workerBaseType(w) === "review";

// The status follows the reviewer's own text, not the recorded mission.review verdict,
// which has differed from it before. No reviewer text or no explicit verdict -> unclear.
export function reviewerVerdict(mission) {
  const reviewers = (mission?.workers || []).filter(isReviewer);
  const w = [...reviewers].reverse().find((x) => REVIEW_DONE.has(String(x.status || "")) && String(x.output || "").trim())
    || [...reviewers].reverse().find((x) => String(x.output || "").trim());
  if (!w) return { verdict: null, blockers: 0 };
  let review = null;
  try { review = extractReview(w.output); } catch { review = null; }
  const verdict = review?.verdict === "Approve" || review?.verdict === "Request changes" ? review.verdict : null;
  return {
    verdict,
    blockers: verdict === "Request changes" ? (review.blockers || []).length : 0,
    blockerTexts: verdict === "Request changes" ? (review.blockers || []) : [],
  };
}

export function reviewStatusFor(rec, d) {
  const state = d?.state;
  if (state === "waiting_approval") return { state: "pending", description: "Waiting for approval" };
  if (state === "started" || state === "queued" || state === "starting" || state === "pending") return { state: "pending", description: "Reviewing" };
  if (state === "waiting") return { state: "pending", description: "Waiting for a decision in Swarm" };
  if (state === "done") {
    const v = reviewerVerdict(d.mission);
    if (v.verdict === "Approve") return { state: "success", description: "Approved" };
    if (v.verdict === "Request changes") {
      return { state: "failure", description: "Changes requested" + (v.blockers > 0 ? ": " + v.blockers : "") };
    }
    return { state: "error", description: "Review finished without a clear verdict" };
  }
  const errors = {
    rejected: "Review launch rejected",
    expired: "Review approval expired",
    skipped: "Review skipped",
    deleted: "Review mission deleted",
    stopped: "Review stopped",
    cancelled: "Review cancelled",
    budget_stopped: "Review stopped: budget exhausted",
    failed: "Review failed",
  };
  if (state === "failed" && d?.mission?.review && d.mission.review.verdict === null && reviewerVerdict(d.mission).verdict === null) {
    return { state: "error", description: "Review finished without a clear verdict" };
  }
  return { state: "error", description: errors[state] || "Review ended with an error" };
}

function missionLink(missionId, env = process.env) {
  if (!missionId) return null;
  const base = String(env.SWARM_PUBLIC_URL || "").replace(/\/+$/, "");
  try {
    const u = new URL(base);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || !isPublicHost(u.hostname)) return null;
  } catch { return null; }
  return base + "/?view=missions&mission=" + encodeURIComponent(missionId);
}

export function runGh(args, input = undefined) {
  return new Promise((resolve, reject) => {
    const child = spawn("gh", args, {
      env: { ...buildAgentEnv({ baseEnv: process.env }), GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "", err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.on("data", (d) => { if (out.length < 8 * 1024 * 1024) out += d; });
    child.stderr.on("data", (d) => { if (err.length < 4000) err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      const e = new Error(err || "gh exited with code " + code);
      e.status = Number((err.match(/HTTP\s+(\d{3})/) || [])[1] || 0);
      reject(e);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

export function createPrReviewComments({
  db, missions, projects, getTriggers = () => [], getNodes = () => [],
  gh = runGh, logger = console, tickMs = 3000, retries = 2, retryMs = 1000,
}) {
  let timer = null;
  let chain = Promise.resolve();
  let viewer = null;

  function load() {
    const row = db().prepare("SELECT value FROM meta WHERE key = ?").get(KEY);
    return row ? JSON.parse(row.value) : { records: {}, deliveries: [] };
  }
  function save(data) {
    const entries = Object.entries(data.records);
    if (entries.length > 500) {
      const done = entries.filter(([, r]) => r.final && !r.pending).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (const [k] of done.slice(0, entries.length - 500)) delete data.records[k];
    }
    data.deliveries = data.deliveries.slice(-300);
    db().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(KEY, JSON.stringify(data));
  }
  function context(projectId = null) {
    const hosts = [os.hostname()];
    const paths = [process.env.HOME, process.env.SWARM_DATA_DIR, process.cwd()];
    const secrets = [];
    try {
      for (const n of getNodes() || []) {
        hosts.push(n.hostname, n.name);
        if (n.id !== "local") hosts.push(n.id);
        for (const r of n.repos || []) paths.push(typeof r === "string" ? r : r?.path);
      }
    } catch {}
    try { for (const t of getTriggers() || []) if (t.webhook?.secret) secrets.push(t.webhook.secret); } catch {}
    try {
      if (projectId) {
        const p = projects.get(projectId);
        for (const r of p?.repos || []) if (r.path) paths.push(r.path);
        for (const v of Object.values(p?.agentEnv || {})) if (typeof v === "string" && v.length >= 3) secrets.push(v);
      }
    } catch {}
    return { env: process.env, hosts, paths, secrets };
  }
  function logError(where, e, ctx = null) {
    try {
      // Log only the error class and HTTP status: gh errors may echo sensitive request data.
      const kind = String(e?.code || e?.name || "Error").replace(/[^A-Za-z0-9_]/g, "").slice(0, 40);
      const status = Number(e?.status) || Number((String(e?.message || "").match(/HTTP\s+(\d{3})/) || [])[1]) || 0;
      logger.warn("[pr-review-comments] " + where + " (" + kind + (status ? ", HTTP " + status : "") + ")");
    } catch {}
  }
  function serial(fn) {
    chain = chain.then(fn).catch((e) => logError("sync failed", e));
    return chain;
  }

  function carryStatus(prev, headSha) {
    const close = [...(prev?.statusClose || [])];
    const mayBePending = Boolean(prev?.statusMayBePending || String(prev?.statusPublished || "").startsWith("pending|"));
    // A replaced review that was still pending on another commit must not stay pending forever.
    if (prev?.headSha && mayBePending && prev.headSha !== headSha) {
      close.push({ sha: prev.headSha, missionId: prev.missionId || null, fixedState: prev.fixedState || null });
    }
    const same = prev?.headSha && prev.headSha === headSha;
    return {
      headSha,
      statusMayBePending: same ? mayBePending : false,
      statusPublished: same ? prev.statusPublished || null : null,
      statusClose: close.filter((c, i, a) => c.sha !== headSha && a.findIndex((x) => x.sha === c.sha) === i).slice(-10),
      statusRounds: 0,
      statusRetryAt: 0,
      statusAbandoned: false,
    };
  }

  // Approval-gated triggers: the single PR comment says the review waits for approval,
  // then rejected/expired. A repeated pending request for the same PR keeps the comment as is.
  function recordApproval(trigger, run, payload) {
    try {
      if (trigger.kind !== "webhook" || trigger.webhook?.githubComments !== true || trigger.target?.type !== "mission") return;
      if (!["waiting_approval", "rejected", "expired"].includes(run.status)) return;
      const pr = resolvePr(trigger, payload, projects);
      if (!pr) return;
      const data = load();
      const key = pr.repo.toLowerCase() + "#" + pr.number;
      const prev = data.records[key];
      if (run.status === "waiting_approval" && prev?.fixedState === "waiting_approval" && prev.triggerRunId === run.id) return;
      const headSha = headShaOf(payload) || (prev?.triggerRunId === run.id ? prev?.headSha || null : null);
      data.records[key] = {
        ...pr,
        ...carryStatus(prev, headSha),
        missionId: null,
        triggerRunId: run.id,
        commentId: prev?.commentId || null,
        previous: Boolean(prev),
        fixedState: run.status,
        reason: String(run.reason || ""),
        published: null,
        pending: true,
        final: false,
        rounds: 0,
        retryAt: 0,
        updatedAt: Date.now(),
        revision: run.id + ":" + run.status,
      };
      save(data);
      serial(() => syncOne(key));
      serial(() => syncStatus(key));
    } catch (e) {
      logError("could not track approval", e);
    }
  }

  function record(trigger, run, payload, delivery = "") {
    try {
      if (trigger.kind !== "webhook" || trigger.webhook?.githubComments !== true || trigger.target?.type !== "mission") return;
      if (run.status === "queued") return;
      const pr = resolvePr(trigger, payload, projects);
      if (!pr) {
        logger.warn("[pr-review-comments] ignored: webhook PR does not match the trigger project repository");
        return;
      }
      const data = load();
      const deliveryKey = delivery ? String(delivery).slice(0, 120) : "";
      if (deliveryKey && data.deliveries.includes(deliveryKey)) return;
      if (deliveryKey) data.deliveries.push(deliveryKey);
      const key = pr.repo.toLowerCase() + "#" + pr.number;
      const prev = data.records[key];

      // A skipped or failed delivery never replaces a review that already has a mission:
      // while it runs, note the skip; once it finished, keep the published verdict.
      if ((run.status === "skipped" || run.status === "error") && prev?.missionId) {
        let m = null;
        try { m = missions.get(prev.missionId); } catch {}
        if (run.status === "skipped" && m && ACTIVE.has(m.status) && !prev.final) {
          Object.assign(prev, { skippedNotice: true, pending: true, rounds: 0, retryAt: 0, updatedAt: Date.now() });
          save(data);
          serial(() => syncOne(key));
      serial(() => syncStatus(key));
        } else {
          save(data);
        }
        return;
      }

      const fixedState = run.status === "skipped" ? "skipped" : run.status === "error" ? "error" : null;
      const headSha = headShaOf(payload) || (run.approvedAt && prev?.triggerRunId === run.id ? prev?.headSha || null : null);
      data.records[key] = {
        ...pr,
        ...carryStatus(prev, headSha),
        missionId: run.missionId || null,
        commentId: prev?.commentId || null,
        previous: prev && run.approvedAt && prev.triggerRunId === run.id ? Boolean(prev.previous) : Boolean(prev),
        fixedState,
        reason: fixedState ? String(run.reason || "") : "",
        published: null,
        pending: true,
        final: false,
        rounds: 0,
        retryAt: 0,
        updatedAt: Date.now(),
        revision: run.id,
      };
      save(data);
      serial(() => syncOne(key));
      serial(() => syncStatus(key));
    } catch (e) {
      logError("could not track run", e);
    }
  }

  async function findMarked(rec) {
    // Only trust a marker written by the hub's own GitHub account.
    if (!viewer) viewer = String(await gh(["api", "user", "--jq", ".login"])).trim();
    if (!viewer) throw new Error("GitHub account unavailable");
    const marker = markerFor(rec.repo, rec.number);
    const found = [];
    for (let page = 1; page <= 20; page++) {
      const list = JSON.parse(await gh(["api", "--method", "GET", "repos/" + rec.repo + "/issues/" + rec.number + "/comments?per_page=100&page=" + page]));
      if (!Array.isArray(list)) throw new Error("unexpected GitHub response");
      for (const c of list) {
        if (String(c.body || "").includes(marker) && String(c.user?.login || "").toLowerCase() === viewer.toLowerCase()) found.push(c);
      }
      if (list.length < 100) return found;
    }
    throw new Error("too many comments");
  }

  async function findExisting(rec) {
    const found = await findMarked(rec);
    return found[0] || null;
  }

  async function dropExtraMarkers(rec, keepId) {
    const marked = await findMarked(rec);
    for (const c of marked) {
      if (c.id === keepId) continue;
      try {
        await gh(["api", "--method", "DELETE", "repos/" + rec.repo + "/issues/comments/" + c.id]);
      } catch (e) {
        if (e.status !== 404 && e.status !== 410) throw e;
      }
    }
  }

  async function withCommentLock(fn) {
    const file = path.join(dataDir(), "pr-review-comments.lock");
    const started = Date.now();
    let held = false;
    while (!held) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const fd = fs.openSync(file, "wx");
        fs.writeFileSync(fd, String(process.pid));
        fs.closeSync(fd);
        held = true;
      } catch (e) {
        if (e.code !== "EEXIST" && e.code !== "ENOENT") throw e;
        if (e.code === "EEXIST") {
          try {
            const pid = Number(fs.readFileSync(file, "utf8"));
            if (pid && pid !== process.pid) {
              try { process.kill(pid, 0); }
              catch (err) {
                if (err && err.code === "ESRCH") {
                  fs.unlinkSync(file);
                  continue;
                }
              }
            } else if (Date.now() - fs.statSync(file).mtimeMs > 60000) {
              // Unreadable or own leftover lock. Do not steal a live holder.
              fs.unlinkSync(file);
              continue;
            }
          } catch {}
        }
        if (Date.now() - started > 20000) return undefined;
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    try { return await fn(); }
    finally {
      if (held) {
        try {
          if (Number(fs.readFileSync(file, "utf8")) === process.pid) fs.unlinkSync(file);
        } catch {}
      }
    }
  }

  async function write(rec, body) {
    const input = JSON.stringify({ body });
    const patch = (id) => gh(["api", "--method", "PATCH", "repos/" + rec.repo + "/issues/comments/" + id, "--input", "-"], input);
    let id = null;
    if (rec.commentId) {
      try {
        await patch(rec.commentId);
        id = rec.commentId;
      } catch (e) {
        if (e.status !== 404 && e.status !== 410) throw e;
        rec.commentId = null;
      }
    }
    if (!id) {
      const found = await findExisting(rec);
      if (found) {
        if (found.body !== body) await patch(found.id);
        id = found.id;
      }
    }
    if (!id) {
      const created = JSON.parse(await gh(["api", "--method", "POST", "repos/" + rec.repo + "/issues/" + rec.number + "/comments", "--input", "-"], input));
      if (!created?.id) throw new Error("GitHub did not return a comment id");
      id = created.id;
    }
    await dropExtraMarkers(rec, id);
    return id;
  }

  function desired(rec) {
    if (rec.fixedState) return { state: rec.fixedState, mission: null, final: rec.fixedState !== "waiting_approval" };
    let m = null;
    try { m = missions.get(rec.missionId); }
    catch (e) {
      if (e?.status !== 404 && !/not found/i.test(String(e?.message || ""))) throw e;
    }
    if (!m) return { state: "deleted", mission: null, final: true };
    if (["running", "queued", "starting", "pending"].includes(m.status)) return { state: "started", mission: m, final: false };
    if (m.status === "waiting_human") return { state: "waiting", mission: m, final: false };
    return { state: m.status || "error", mission: m, final: true };
  }

  async function syncOne(key) {
    return withCommentLock(() => syncOneLocked(key));
  }

  async function syncOneLocked(key) {
    const rec = load().records[key];
    if (!rec || (rec.retryAt && Date.now() < rec.retryAt)) return;
    const persist = (patch) => {
      const cur = load();
      const now = cur.records[key];
      if (!now) return;
      if (patch.commentId) now.commentId = patch.commentId;
      if (now.revision === rec.revision) {
        Object.assign(now, patch);
        if (now.skippedNotice && !rec.skippedNotice) now.pending = true;
      }
      save(cur);
    };
    const stateKey = (d) => d.state + (rec.skippedNotice ? "|skipped" : "");
    let projectMissing = false;
    let p = null;
    try {
      p = projects.get(rec.projectId);
    } catch (e) {
      if (e?.status === 404 || /not found|unknown project/i.test(String(e?.message || ""))) projectMissing = true;
      else {
        // Transient read failure: retry later instead of blocking the comment for good.
        persist({ pending: true, retryAt: Date.now() + 30000 });
        logError("project lookup failed, will retry", e);
        return;
      }
    }
    if (projectMissing || !(p?.repos || []).some((r) => String(r.slug || "").toLowerCase() === rec.repo.toLowerCase())) {
      persist({ pending: false, final: true, blocked: true });
      logError("comment blocked by project repository", null);
      return;
    }

    let d = desired(rec);
    // Progress is shown by the "Swarm / review" commit status; no "review started" comment.
    // An existing comment (for example the previous verdict) stays until the next state.
    if (d.state === "started") {
      persist({ published: stateKey(d), pending: false, final: false });
      return;
    }
    if (rec.published === stateKey(d)) {
      persist({ pending: false, final: d.final });
      return;
    }
    for (let attempt = 0; attempt <= retries; attempt++) {
      // A newer review of the same PR will publish its own state.
      const latest = load().records[key];
      if (!latest || latest.revision !== rec.revision) return;
      d = desired(rec);
      try {
        const id = await write(rec, renderComment(rec, d.mission, d.state, context(rec.projectId)));
        persist({ commentId: id, published: stateKey(d), pending: false, final: d.final, rounds: 0, retryAt: 0, updatedAt: Date.now() });
        return;
      } catch (e) {
        logError("GitHub request failed, attempt " + (attempt + 1) + "/" + (retries + 1), e);
        if (attempt < retries) await new Promise((r) => setTimeout(r, retryMs * (attempt + 1)));
      }
    }
    const rounds = (rec.rounds || 0) + 1;
    persist({
      commentId: rec.commentId,
      pending: rounds < 3,
      final: false,
      // Keep the record retained even if GitHub remains unavailable; a state change retries.
      rounds,
      failedState: stateKey(d),
      retryAt: rounds < 3 ? Date.now() + 30000 * rounds : 0,
      abandoned: rounds >= 3,
    });
  }

  // ---- GitHub commit status "Swarm / review" -------------------------------
  // Independent from the comment: its own published marker, retries and failures.
  const statusKey = (st) => st.state + "|" + st.description;

  async function postStatus(rec, sha, st, missionId) {
    const body = { state: st.state, context: REVIEW_STATUS_CONTEXT, description: String(st.description).slice(0, 140) };
    const link = missionLink(missionId);
    if (link) body.target_url = link;
    await gh(["api", "--method", "POST", "repos/" + rec.repo + "/statuses/" + sha, "--input", "-"], JSON.stringify(body));
  }

  async function latestStatus(rec, sha) {
    const list = JSON.parse(await gh(["api", "--method", "GET", "repos/" + rec.repo + "/commits/" + sha + "/statuses?per_page=100"]));
    if (!Array.isArray(list)) return null;
    // GitHub returns newest first.
    return list.find((x) => x && x.context === REVIEW_STATUS_CONTEXT) || null;
  }

  function patchStatus(key, revision, patch) {
    const cur = load();
    const now = cur.records[key];
    if (!now || now.revision !== revision) return;
    Object.assign(now, patch);
    save(cur);
  }

  // Persist the intended write before calling GitHub, so a replacement or restart
  // still knows that this commit may have a pending status.
  function trackStatusWrite(key, rec, wanted, after = false) {
    const cur = load();
    const now = cur.records[key];
    if (!now) return;
    if (now.headSha === rec.headSha) {
      // A failed final write may leave the earlier pending status on GitHub.
      now.statusMayBePending = wanted.state === "pending" || (!after && Boolean(now.statusMayBePending)) || (!after && String(now.statusPublished || "").startsWith("pending|"));
      if (after && now.revision !== rec.revision) now.statusPublished = null;
    } else if (after && wanted.state !== "pending") {
      // The finished review reached GitHub; do not queue another close for it.
      now.statusClose = (now.statusClose || []).filter((c) => !(c.sha === rec.headSha && c.missionId === (rec.missionId || null)));
    } else if (wanted.state === "pending") {
      const close = [...(now.statusClose || [])];
      if (!close.some((c) => c.sha === rec.headSha)) close.push({ sha: rec.headSha, missionId: rec.missionId || null, fixedState: rec.fixedState || null });
      now.statusClose = close.slice(-10);
    } else {
      return;
    }
    save(cur);
  }

  async function syncStatus(key, { verify = false } = {}) {
    const rec = load().records[key];
    if (!rec || rec.blocked) return;
    if (rec.statusRetryAt && Date.now() < rec.statusRetryAt && !verify) return;
    const close = [...(rec.statusClose || [])];
    const wanted = rec.headSha ? reviewStatusFor(rec, desired(rec)) : null;
    const wantedKey = wanted ? statusKey(wanted) : null;
    if (!close.length && (!wanted || (!verify && rec.statusPublished === wantedKey))) return;
    if (!close.length && rec.statusAbandoned && rec.statusFailedKey === wantedKey && !verify) return;
    try {
      const left = [];
      for (const c of close) {
        if (!c?.sha || c.sha === rec.headSha) continue;
        try {
          // Preserve a finished review's result if only its publication was still outstanding.
          let closing = { state: "error", description: "Review superseded by a newer review" };
          if (c.missionId || c.fixedState) {
            const old = desired(c);
            if (old.final) closing = reviewStatusFor(c, old);
          }
          await postStatus(rec, c.sha, closing, c.missionId);
        } catch (e) {
          if (e.status === 404 || e.status === 422) continue;
          left.push(c);
        }
      }
      let published = rec.statusPublished || null;
      if (wanted) {
        let same = published === wantedKey;
        if (verify) {
          const remote = await latestStatus(rec, rec.headSha);
          same = Boolean(remote) && remote.state === wanted.state && String(remote.description || "") === wanted.description;
        }
        if (!same) {
          trackStatusWrite(key, rec, wanted);
          await postStatus(rec, rec.headSha, wanted, rec.missionId);
          const current = load().records[key];
          if (current && current.revision !== rec.revision) trackStatusWrite(key, rec, wanted, true);
        }
        published = wantedKey;
      }
      patchStatus(key, rec.revision, {
        statusClose: left,
        statusPublished: published,
        statusMayBePending: Boolean(wanted && wanted.state === "pending"),
        statusRounds: left.length ? rec.statusRounds || 0 : 0,
        statusRetryAt: left.length ? Date.now() + 30000 : 0,
        statusAbandoned: false,
        statusFailedKey: null,
      });
    } catch (e) {
      // Never let a status failure affect the review or the comment.
      logError("review status publish failed", e);
      const rounds = (rec.statusRounds || 0) + 1;
      patchStatus(key, rec.revision, {
        statusRounds: rounds,
        statusRetryAt: rounds < 5 ? Date.now() + 30000 * rounds : Date.now() + 10 * 60 * 1000,
        statusAbandoned: false,
        statusFailedKey: wantedKey,
      });
    }
  }

  async function reconcilePublished(key) {
    const rec = load().records[key];
    if (!rec || rec.blocked || !rec.commentId) return;
    const marked = await findMarked(rec);
    const keep = marked.find((c) => c.id === rec.commentId) || marked[marked.length - 1];
    if (!keep) return;
    const d = desired(rec);
    // Progress is shown by the commit status. Leave any existing comment unchanged while the review runs.
    if (d.state === "started") return;
    const body = renderComment(rec, d.mission, d.state, context(rec.projectId));
    if (keep.body !== body) {
      await gh(["api", "--method", "PATCH", "repos/" + rec.repo + "/issues/comments/" + keep.id, "--input", "-"], JSON.stringify({ body }));
    }
    if (marked.length > 1) await dropExtraMarkers(rec, keep.id);
    if (keep.id !== rec.commentId) {
      const cur = load();
      if (cur.records[key]) {
        cur.records[key].commentId = keep.id;
        save(cur);
      }
    }
  }

  let ticking = false;
  let bootReconcile = true;
  const reconciledAt = new Map();
  function tick() {
    if (ticking) return chain;
    ticking = true;
    return serial(async () => {
      try {
        for (const key of Object.keys(load().records)) {
          try {
            const rec = load().records[key];
            if (!rec || rec.blocked) continue;
            const statusSettled = !(rec.statusClose || []).length
              && (!rec.headSha || rec.statusPublished === statusKey(reviewStatusFor(rec, desired(rec))));
            if (rec.final && !rec.pending && statusSettled && Date.now() - rec.updatedAt > 24 * 3600 * 1000) continue;
            try {
              await syncStatus(key, { verify: bootReconcile });
            } catch (e) {
              logError("review status sync failed", e);
            }
            const d = desired(rec);
            const wanted = d.state + (rec.skippedNotice ? "|skipped" : "");
            if (!rec.pending && rec.published === wanted) {
              const last = reconciledAt.get(key) || 0;
              if (bootReconcile || Date.now() - last > 5 * 60 * 1000) {
                const ran = await withCommentLock(async () => { await reconcilePublished(key); return true; });
                if (ran) reconciledAt.set(key, Date.now());
              }
              continue;
            }
            if (rec.failedState && rec.failedState !== wanted) {
              const cur = load();
              Object.assign(cur.records[key], { retryAt: 0, rounds: 0, abandoned: false, failedState: null, pending: true });
              save(cur);
            } else if (rec.abandoned || (rec.retryAt && Date.now() < rec.retryAt)) {
              continue;
            }
            await syncOne(key);
          } catch (e) {
            logError("sync failed", e);
          }
        }
      } finally {
        ticking = false;
        bootReconcile = false;
      }
    });
  }

  return {
    record,
    recordApproval,
    tick,
    idle: () => chain,
    start() {
      if (timer) return;
      timer = setInterval(() => tick(), tickMs);
      timer.unref?.();
      tick();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

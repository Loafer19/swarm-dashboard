// Check suggestions from reviews.
// When reviewers request changes for the same reason in two different reviews (same project),
// Swarm proposes a new "check" memory entry and a target scope. It is added only when the owner
// accepts it (Inbox, Memory page or Telegram). A rejected suggestion is remembered and not proposed again.
//
// Reason matching is deliberately simple and explainable:
// 1. Take the reviewer's blockers and P0-P4 findings.
// 2. A finding maps to a category when it contains one of that category's keywords (first match wins).
// 3. Otherwise its key is the 3 longest significant words, sorted ("words: a + b + c").
import crypto from "node:crypto";
import { readJson, writeJson } from "./data-dir.js";
import { reviewerVerdict } from "./quality-metrics.js";
import { extractReviewBlockers } from "./review-report.js";
import { filesMatchGlobs } from "./memory-checks.js";

const FILE = "memory-check-suggestions.json";
const THRESHOLD = 2;
const MAX_SUGGESTIONS = 300;

const nowIso = () => new Date().toISOString();
const uid = () => "chksug_" + crypto.randomBytes(4).toString("hex");

export const REASON_CATEGORIES = [
  { id: "ui", label: "UI / visual", re: /\b(themes?|mobile|390\s?px|responsive|layout|overflow|css|colou?rs?|contrast|viewport|desktop|ui|ux|styling|alignment)\b|тем|мобільн|верстк/i, check: "Check the UI in every theme and at desktop and 390px, including state after actions." },
  { id: "security", label: "Security", re: /\b(security|auth\w*|secrets?|tokens?|injection|ssrf|xss|csrf|traversal|escap\w*|sanitiz\w*|permission)\b|безпек|секрет/i, check: "Check auth, input validation, secret handling and injection/SSRF paths for the changed code." },
  { id: "edge", label: "Restart / error paths", re: /\b(restart\w*|reload\w*|reconnect\w*|disconnect\w*|shutdown|race|lifecycle|startup|crash\w*|error (?:path|handling)|timeout\w*|retry|retries)\b|рестарт|перезапуск/i, check: "Check error, restart, reconnect and shutdown paths, including corrupt or missing input." },
  { id: "checks", label: "Verification", re: /\b(tests?|testing|coverage|verif\w*|smoke|untested|not run|did not run|e2e)\b|тест/i, check: "Run checks that exercise the changed behaviour on the real path and report the command and result." },
  { id: "config", label: "Config / deploy", re: /\b(config\w*|deploy\w*|compose|dockerfile|env|environment variable|\.env|healthcheck|ci workflow|workflow)\b|деплой|конфіг/i, check: "Check config, compose, env and deploy files still work with real values." },
  { id: "scope", label: "Scope / stray files", re: /\b(stray|unrelated|out of scope|debug|console\.log|temp files?|lock ?file|leftover)\b|зайв/i, check: "Check the diff contains only files the task needs, with no debug code, temp files or unrelated edits." },
  { id: "goal", label: "Goal / requirements", re: /\b(acceptance|criteria|criterion|requirements?|missing|not implemented|goal|contract)\b|вимог|критері/i, check: "Check every acceptance criterion and existing contract of the task is met." },
];

const STOP = new Set(("the a an and or but of to in on for with is are was were be been it its this that these those not no as at by from into than then so if when which who whom whose what why how can could should would will shall may might must do does did done has have had having also only just very more most such any all each every there their them they we you your our i me my he she his her about after before over under again same other some because while where here out up down off once both few own too s t reviewer review verdict request requested changes change blocker blockers blocking issue issues minor nit nits please should must needs need").split(/\s+/));

function bad(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  throw e;
}

function copy(v) { return JSON.parse(JSON.stringify(v)); }

function proseOnly(text) {
  return String(text || "").replace(/\x60+[^\x60]*\x60+/g, " ")
    .replace(/https?:\/\/\S+|\S*[/\\]\S*|\b[\w.-]+\.(?:m?js|cjs|[jt]sx|ts|json|md|css|html)\b(?::\d+)?/gi, " ");
}

// Reuse review blockers and add explicitly prioritised findings.
export function extractFindings(text) {
  const lines = [];
  let fence = false, skip = false, examples = false, detail = false;
  const rated = (s) => /^\[?P[0-4]\]?(?:$|[\s:.—–-])/i.test(
    s.trim().replace(/^(?:[-*+•]|\d+[.)]|#{1,6})\s+/, "").replace(/\*\*|__/g, ""));
  const verification = /^(?:self[- ]?checks?|checks?|checked|verification|verified|contract check|confirmed against|summary|examples?|evidence)(?=$|[^\p{L}])/iu;
  const sections = /^(?:blockers?|blocking issues|findings|non[- ]?blocking|optional|suggestions?|блокери|блокуючі зауваження|блокуючі проблеми|неблокуюч\p{L}*)(?=$|[^\p{L}])/iu;

  for (const raw of String(text || "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (/^(?:\x60{3,}|~{3,})/.test(line)) { fence = !fence; continue; }
    if (fence || /^\s*\{"type"/.test(line) || line.startsWith(">")) continue;
    const p = line.replace(/^#{1,6}\s+/, "").replace(/\*\*|__/g, "");
    const boldOnly = /^\*\*[^*]+\*\*:?$/.test(line);
    const section = /^#{1,6}\s/.test(line) ? !rated(line) :
      (boldOnly && (verification.test(p) || sections.test(p))) ||
      (sections.test(p) && /:$/.test(p));
    if (section) {
      skip = verification.test(p);
      examples = false;
      detail = false;
      lines.push(raw);
      continue;
    }
    if (skip) continue;

    const nested = /^\s+/.test(raw) && /^(?:[-*+•]|\d+[.)])\s/.test(line);
    if (nested) continue;
    if (rated(line)) {
      examples = false;
      detail = false;
    } else {
      const label = p.replace(/^(?:[-*+•]|\d+[.)])\s+/, "");
      if (verification.test(label) && /:$/.test(label) && !/^(?:[-*+•]|\d+[.)])\s/.test(line)) {
        examples = true;
        lines.push("");
        continue;
      }
      if (/^(?:impact|suggested fix(?:es)?|fix|recommendation|explanation)(?:\s*[:.—–-]|\s*$)/i.test(label)) {
        detail = true;
        lines.push("");
        continue;
      }
      if (/^(?:[-*+•]|\d+[.)])\s/.test(line) || /^\*\*/.test(line)) {
        if (!/^\*\*Confirmed/i.test(line)) detail = false;
      }
      if (examples || detail) {
        // Plain detail paragraphs end at a blank line; examples end at the next explicit finding.
        if (!line) detail = false;
        continue;
      }
    }
    if (/^(?: {4}|\t)/.test(raw)) {
      // Keep indented descriptions, but not indented code that starts its own finding.
      const previous = lines.findLast((x) => x.trim()) || "";
      if (rated(line) || !previous || /^#{1,6}\s/.test(previous.trim())) continue;
      lines.push(line);
    } else lines.push(raw);
  }

  // Prioritised findings are read once below; the shared parser supplies unlabelled blockers.
  const candidates = extractReviewBlockers(lines.join("\n")).filter((x) => !rated(x));
  for (let i = 0; i < lines.length; i++) {
    if (!rated(lines[i])) continue;
    const item = lines[i].trim().replace(/^(?:[-*+•]|\d+[.)]|#{1,6})\s+/, "");
    let finding = item;
    // Some findings put only the location on the priority line and the description below it.
    let j = i + 1;
    const short = (proseOnly(item.replace(/\*\*|__/g, "")).match(/\p{L}{3,}/gu) || []).filter((w) => !/^confirmed$/i.test(w)).length < 4;
    if (short && !lines[j]?.trim()) j++;
    for (; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next || /^(?:[-*+•]\s|\d+[.)]\s|#)/.test(next) || rated(next) || (/^\*\*/.test(next) && !/^\*\*Confirmed/i.test(next))) break;
      finding += " " + next;
    }
    candidates.push(finding);
  }

  const out = [];
  for (const c of candidates) {
    const l = String(c).trim().replace(/^#{1,6}\s+/, "").replace(/\*\*|__/g, "")
      .replace(/^\[?P[0-4]\]?\s*(?:[:—–-]\s*)?/i, "").replace(/^(?:blocker|blocking)\s*[:—–-]\s*/i, "").trim();
    if (/^(?:minor|nit|optional)\s*[:.]/i.test(l)) continue;
    if (/^["“«].*["”»](?:\s*(?:→|->|=>).*)?$/.test(l)) continue;
    if ((proseOnly(l).match(/\p{L}{3,}/gu) || []).filter((w) => !/^(?:null|undefined|true|false|confirmed|none|and|also)$/i.test(w)).length < 2) continue;
    const f = l.slice(0, 300);
    if (!out.includes(f)) out.push(f);
  }
  return out.slice(0, 12);
}

const GENERIC = new Set("null undefined true false none empty server servers store return returns returned fail fails failed failing failure error errors broken wrong missing confirmed assumption impact suggested fix code file files line lines path paths value values data still existing current previous first second using uses make calls process processes".split(" "));

export function significantWords(finding) {
  return [...new Set(proseOnly(finding).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").split(/\s+/)
    .filter((w) => w.length >= 4 && !STOP.has(w) && !GENERIC.has(w) && !/^\d+$/.test(w)))];
}

export function reasonKey(finding) {
  const t = proseOnly(finding);
  for (const c of REASON_CATEGORIES) if (c.re.test(t)) return { key: "cat:" + c.id, category: c.id, label: c.label };
  const words = significantWords(finding);
  words.sort((a, b) => b.length - a.length || a.localeCompare(b));
  const top = words.slice(0, 3).sort();
  if (!top.length) return null;
  return { key: "words:" + top.join("+"), category: null, label: top.join(", "), words };
}

function similarReasons(a, b) {
  const previous = a.filter((w) => !STOP.has(w) && !GENERIC.has(w));
  const shared = previous.filter((w) => b.includes(w)).length;
  return shared >= 3 && 2 * shared / (previous.length + b.length) >= 0.5;
}

export function createCheckSuggestions({ memoryScopes, projects = null } = {}) {
  let data = null;

  function load() {
    if (data) return data;
    const raw = readJson(FILE, null);
    data = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    if (!Array.isArray(data.reviews)) data.reviews = [];
    if (!Array.isArray(data.suggestions)) data.suggestions = [];
    return data;
  }
  function save() {
    const d = load();
    if (d.reviews.length > 1000) d.reviews = d.reviews.slice(-1000);
    if (d.suggestions.length > MAX_SUGGESTIONS) d.suggestions = d.suggestions.slice(-MAX_SUGGESTIONS);
    writeJson(FILE, d);
  }

  function projectIdsOf(m) {
    let ids = Array.isArray(m.projectIds) ? m.projectIds.map(String) : [];
    try {
      const inferred = projects?.inferProjectIdsForMission?.(m) || [];
      if (inferred.length) ids = [...new Set([...ids, ...inferred.map(String)])];
    } catch {}
    return ids;
  }

  function projectScopeFor(m) {
    const scopes = memoryScopes.list();
    if (m.projectScopeId && scopes.some((s) => s.id === m.projectScopeId)) return scopes.find((s) => s.id === m.projectScopeId);
    for (const pid of projectIdsOf(m)) {
      try {
        const p = projects?.get(pid);
        if (p?.memoryScopeId && scopes.some((s) => s.id === p.memoryScopeId)) return scopes.find((s) => s.id === p.memoryScopeId);
      } catch {}
      const byPid = scopes.find((s) => s.scopeType === "project" && String(s.projectId || "") === pid);
      if (byPid) return byPid;
    }
    return null;
  }

  function coderHandbook() {
    const scopes = memoryScopes.list();
    return scopes.find((s) => s.id === "handbook-coder") || scopes.find((s) => s.scopeType === "handbook" && s.role === "coder") || null;
  }

  // Target scope: a domain whose globs match the changed files of the rejected work (or the UI domain for UI
  // reasons), else the project memory, else the Coder Handbook.
  function pickTarget(category, files, m) {
    const scopes = memoryScopes.list();
    const domains = scopes.filter((s) => s.scopeType === "domain" && (s.fileGlobs || []).length);
    const byFiles = domains.find((d) => filesMatchGlobs(files || [], d.fileGlobs));
    if (byFiles && (category === "ui" || category === "checks" || !category)) return byFiles;
    if (category === "ui") {
      const ui = domains.find((d) => d.id === "domain-ui");
      if (ui) return ui;
    }
    return projectScopeFor(m) || coderHandbook() || scopes.find((s) => s.id === "global") || null;
  }

  function activeChecks() {
    const out = [];
    for (const s of memoryScopes.list()) for (const it of s.items || []) {
      if (it.type === "check" && !it.removed && (it.status || "active") === "active") out.push({ scope: s, it });
    }
    return out;
  }

  // A reason already covered by an active default check (same category) or an identical custom reason is not proposed.
  function alreadyCovered(reason) {
    for (const { it } of activeChecks()) {
      if (it.enabled === false) continue;
      if (reason.category && it.defaultCheck && it.checkId === reason.category) return true;
      const k = reasonKey(it.text);
      if (k && k.key === reason.key && !reason.category) return true;
    }
    return false;
  }

  function suggestedText(reason, finding) {
    if (reason.category) return REASON_CATEGORIES.find((c) => c.id === reason.category).check;
    const f = String(finding || "").replace(/\s+/g, " ").trim();
    return "Check: " + (f.length > 200 ? f.slice(0, 197) + "…" : f);
  }

  // Record one finished reviewer. Returns newly created suggestions.
  function recordReview({ mission, reviewer, coders = [] }) {
    if (!mission || !reviewer || !memoryScopes) return [];
    const verdict = reviewerVerdict(reviewer.output);
    if (verdict !== "changes_requested") return [];
    const d = load();
    const reviewId = mission.id + ":" + reviewer.id + ":" + (reviewer.iteration || 1);
    if (d.reviews.some((r) => r.id === reviewId)) return [];
    const pids = projectIdsOf(mission);
    const projectKey = pids[0] || mission.projectScopeId || "none";
    const files = [];
    for (const c of coders) for (const f of c?.diffSummary?.changedFiles || []) if (!files.includes(f)) files.push(f);
    const findings = extractFindings(reviewer.output);
    const reasons = [];
    // Known word-based reasons of this project, so differently worded findings about the same thing group together:
    // same when they share at least 3 significant words and most of their wording.
    const known = [];
    for (const rv of d.reviews) if (rv.projectKey === projectKey) for (const k of rv.reasons) if (k.words && !known.some((x) => x.key === k.key)) known.push(k);
    for (const x of d.suggestions) if (x.projectKey === projectKey && Array.isArray(x.words) && !known.some((k) => k.key === x.reasonKey)) known.push({ key: x.reasonKey, words: x.words });
    for (const f of findings) {
      const r = reasonKey(f);
      if (!r) continue;
      if (!r.category) {
        const words = significantWords(f);
        const hit = known.find((k) => similarReasons(k.words, words));
        if (hit) r.key = hit.key;
        r.words = hit ? hit.words : words;
      }
      if (!reasons.some((x) => x.key === r.key)) reasons.push({ ...r, finding: f });
    }
    d.reviews.push({ id: reviewId, missionId: mission.id, projectKey, at: nowIso(), reasons: reasons.map((r) => (r.words ? { key: r.key, words: r.words } : { key: r.key })) });
    const created = [];
    for (const r of reasons) {
      const hits = d.reviews.filter((x) => x.projectKey === projectKey && x.reasons.some((k) => (k.key || k) === r.key));
      if (hits.length < THRESHOLD) continue;
      const dup = d.suggestions.find((x) => x.projectKey === projectKey && x.reasonKey === r.key);
      if (dup) {
        dup.count = hits.length;
        if (!dup.missionIds.includes(mission.id)) dup.missionIds.push(mission.id);
        continue;
      }
      if (alreadyCovered(r)) continue;
      const target = pickTarget(r.category, files, mission);
      if (!target) continue;
      const sug = {
        id: uid(),
        projectKey,
        projectId: pids[0] || null,
        reasonKey: r.key,
        ...(r.words ? { words: r.words } : {}),
        category: r.category,
        reasonLabel: r.label,
        text: suggestedText(r, r.finding),
        example: r.finding,
        targetScopeId: target.id,
        targetScopeName: target.name,
        targetScopeType: target.scopeType,
        count: hits.length,
        missionIds: [...new Set(hits.map((h) => h.missionId))],
        missionTitle: mission.title || mission.id,
        status: "pending",
        createdAt: nowIso(),
        resolvedAt: null,
      };
      d.suggestions.push(sug);
      created.push(copy(sug));
    }
    save();
    return created;
  }

  function list({ status = "pending" } = {}) {
    return load().suggestions
      .filter((x) => !status || status === "all" || x.status === status)
      .slice().reverse().map(copy);
  }

  function accept(id, { actor = "owner", targetScopeId = null, text = null } = {}) {
    const d = load();
    const x = d.suggestions.find((y) => y.id === id);
    if (!x) bad("check suggestion not found", 404);
    if (x.status !== "pending") bad("suggestion is already " + x.status, 409);
    const scopeId = targetScopeId || x.targetScopeId;
    const scope = memoryScopes.get(scopeId);
    const item = memoryScopes.appendItem(scope.id, {
      key: "check-" + (x.category || x.reasonKey.replace(/^words:/, "").replace(/\+/g, "-")).slice(0, 40),
      type: "check",
      text: String(text || x.text).trim().slice(0, 1000),
      author: { kind: "user", name: "Accepted suggestion (" + actor + ")" },
      source: { missionId: x.missionIds[x.missionIds.length - 1] || null },
      tags: ["self-check", "suggested"],
    });
    x.status = "accepted";
    x.resolvedAt = nowIso();
    x.resolvedBy = actor;
    x.appliedScopeId = scope.id;
    x.appliedEntryId = item?.id || null;
    save();
    return { suggestion: copy(x), item, scope: memoryScopes.get(scope.id) };
  }

  function reject(id, { actor = "owner" } = {}) {
    const d = load();
    const x = d.suggestions.find((y) => y.id === id);
    if (!x) bad("check suggestion not found", 404);
    if (x.status !== "pending") bad("suggestion is already " + x.status, 409);
    x.status = "rejected";
    x.resolvedAt = nowIso();
    x.resolvedBy = actor;
    save();
    return { suggestion: copy(x) };
  }

  return { recordReview, list, accept, reject };
}

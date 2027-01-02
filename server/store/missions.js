// Supervisor Missions engine: active orchestrator (observe -> decide -> act) loop
// across Paperclip, Local CLI, and Demo adapters.
import crypto from "node:crypto";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { readJson, writeJson } from "./data-dir.js";
import { openDatabase, readMissionArchive, writeMissionArchive } from "./db.js";
import { buildAgentEnv } from "./agent-env.js";
import { describeNodeLinks, resolveAgentNode, resolveHeadNode, hasPeerEdge, resolveModelConfig, resolveSpawnNode, controlParents } from "./topologies.js";
import { workerBaseType, defaultRoles, slugifyRole } from "./roles.js";
import { runIntegrationGate } from "./integration-gate.js";
import {
  isSubMission, integrationBranchFor, subMissionDescendants, collectChildBranchRecords, childrenState,
  integratorPrompt, CHILD_NO_PR_RULE, PARENT_FLOW_RULE, MAX_INTEGRATOR_ATTEMPTS, TERMINAL_MISSION,
  verifyIntegrationBranch,
} from "./sub-mission-rollup.js";
import { getActiveAdapter } from "../adapters/registry.js";
import { diffStatOf, stripToolOutputLines } from "./run-preview.js";
import { SUPERVISOR_PROMPT_CAP, fitSections } from "./prompt-cap.js";
import { applyProjectRulesPrompt, projectLaunchViolation, projectRulesActive, renderProjectRulesBlock } from "./projects.js";
import {
  workerSelfCheckBlock, reviewerSelfCheckBlock, nudgeMessage, parseSelfCheck, needsNudge, selfCheckApplies, fitSelfCheckPrompt, mergeSelfCheckOutput, mergeFollowUpSelfCheck,
} from "./self-check.js";
import { resolveChecks, isDefaultResolution, expectedChecks } from "./memory-checks.js";
import { extractFileHints } from "./memory-context.js";
import { MEMORY_LESSON_GUIDANCE, memoryProblem, memoryKey, findDuplicateMemory, isReadOnlyReviewMission, MAX_LESSON_CHARS, uniqueMemoryKey, hasExplicitMemoryKey } from "./memory-quality.js";
import { reviewerVerdict } from "./quality-metrics.js";
import { extractReview, compactReview, isReportOnlyAudit, auditReportOf } from "./review-report.js";
import { mintMemoryReadToken, memoryApiBase } from "./memory-token.js";
import { resolveArtifact, reportArtifactId, missionArtifacts } from "../routes/artifacts.js";
import { buildSupervisorMemoryContext, buildWorkerMemoryContext, resolveActorScopes, supportsMemoryTools } from "./memory-context.js";
import {
  pc, fetchLogs, PAPERCLIP_API_KEY,
  meaningfulLogText, runResultText, fetchPaperclipRunResult, fetchPaperclipIssueComments, agentCommentText,
} from "../adapters/paperclip.js";
import {
  SUPERVISOR_API_KEY, SUPERVISOR_API_BASE, SUPERVISOR_MODEL, supervisorApiConfigured,
} from "../config.js";
import { createMissionTickGuard } from "../runtime/mission-tick.js";
import { decideWatchdogAction, noteAdapterStuck } from "../runtime/stuck-watchdog.js";

const FILE = "missions.json";
const TICK_MS = 1000;
const LIVE_WATCHDOG_MS = 30000;
const ACTIVE_MISSION = new Set(["running", "waiting_human"]);
const ACTIVE_WORKER = new Set(["pending", "running", "starting", "queued", "in_progress"]);
const DONE_WORKER = new Set(["succeeded", "completed", "done"]);
const FAIL_WORKER = new Set(["failed", "error", "timed_out", "cancelled"]);
const FALLBACK_ROLES = new Map(defaultRoles().map((r) => [r.id, r]));

function normalizeTargetNode(value) {
  const text = String(value == null || value === "" ? "auto" : value).trim().slice(0, 80);
  return text || "auto";
}

// Explicit 0 is a real budget. Clamp still lifts 0 to 0.1 when no project rule would replace it.
// Null, omitted, and non-numeric values are unrestricted. A finite 0 is not.
function finiteBudgetCap(value) {
  if (value == null || (typeof value === "string" && value.trim() === "")) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Child cap for spawnSubMission. Zero stays zero: no fallback to 15 and no 0.5 floor.
// An unrestricted parent keeps the historical default of 15 and that floor.
function subMissionBudgetRemaining(parent) {
  const spentRaw = Number(parent?.costUsd || 0);
  const spent = Number.isFinite(spentRaw) ? spentRaw : 0;
  const cap = finiteBudgetCap(parent?.budgetCapUsd);
  if (cap == null) return Math.max(0.5, Math.round((15 - spent) * 100) / 100);
  if (cap === 0) return 0;
  return Math.max(0.5, Math.round((cap - spent) * 100) / 100);
}

function resolveMissionBudget(explicit, rules) {
  const omitted = explicit == null || (typeof explicit === "string" && explicit.trim() === "");
  const ruleBudget = rules && typeof rules.budgetCapUsd === "number" && Number.isFinite(rules.budgetCapUsd)
    ? rules.budgetCapUsd
    : null;
  if (omitted) {
    if (ruleBudget != null) return ruleBudget <= 0 ? 0 : clamp(ruleBudget, 0.1, 10000, 15);
    return clamp(undefined, 0.1, 10000, 15);
  }
  const n = Number(explicit);
  if (Number.isFinite(n) && n === 0 && ruleBudget != null) return 0;
  return clamp(explicit, 0.1, 10000, 15);
}

function throwLaunchViolation(violation) {
  if (!violation) return;
  const e = new Error(violation.message);
  e.status = violation.status || 400;
  e.code = violation.code;
  throw e;
}
const AUTONOMY_POLICIES = new Set(["co_pilot", "guardrailed", "full_auto"]);
const DEFAULT_STUCK_TIMEOUT_SEC = 300;
const MAX_WATCHDOG_NUDGES = 2;
const MAX_WORKER_RESPAWNS = 2;
const RESUMABLE_STATUS = new Set(["stopped", "budget_stopped", "failed", "cancelled"]);
const BLACKBOARD_KEYS = ["decisions", "contracts", "lockedFiles", "findings"];
const BLACKBOARD_MAX_ITEMS = 40;
const SUPERVISOR_OUTPUT_TAIL_CHARS = 700;
const TITLE_SIMILARITY_THRESHOLD = 0.7;
const MISSION_GOAL_LIMIT = 20000;
const MISSION_NUDGE_LIMIT = 8000;
const REPETITION_CYCLE_LIMIT = Math.max(2, Number(process.env.SWARM_MISSION_REPETITION_CYCLES) || 3);
const PR_CHECK_TTL_MS = 60000;
const SUPERVISOR_BLACKBOARD_CAP = 2400;
const SUPERVISOR_MODES = new Set(["auto", "api", "agent"]);
const RUN_ACTIVE = new Set(["pending", "running", "starting", "queued", "in_progress"]);
const CLOSED_ISSUE = new Set(["done", "cancelled"]);

function normalizeSupervisorMode(value) {
  const raw = String(value || "").trim().toLowerCase();
  return SUPERVISOR_MODES.has(raw) ? raw : "auto";
}

// "api" only when explicitly requested or auto AND a key is configured; never silently bills otherwise.
function resolveSupervisorMode(m) {
  const requested = normalizeSupervisorMode(m?.supervisorMode);
  if (requested === "agent") return "agent";
  return supervisorApiConfigured() ? "api" : "agent";
}

// Billable/active tokens: uncached input + output (excludes cache reads so large prompt caches don't trip maxTokens).
function runActiveTokens(r) {
  if (!r) return 0;
  const hasSplit = r.inputTokens != null || r.outputTokens != null;
  if (hasSplit) {
    const inp = Math.max(0, Number(r.inputTokens || 0));
    const out = Math.max(0, Number(r.outputTokens || 0));
    return Math.round(inp + out);
  }
  if (r.billableTokens != null && Number.isFinite(Number(r.billableTokens))) {
    return Math.max(0, Math.round(Number(r.billableTokens)));
  }
  const direct = r.tokens != null ? Number(r.tokens) : 0;
  const cached = runCachedTokens(r);
  if (Number.isFinite(direct) && direct > 0) {
    return Math.max(0, Math.round(direct >= cached ? direct - cached : direct));
  }
  return 0;
}

function runCachedTokens(r) {
  if (!r) return 0;
  const c = Number(r.cachedInputTokens ?? r.cacheReadTokens ?? r.cachedTokens ?? 0);
  return Number.isFinite(c) && c > 0 ? Math.round(c) : 0;
}

function runTokens(r) {
  return runActiveTokens(r);
}

const PR_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/i;
function extractPrUrl(...texts) {
  for (const t of texts) {
    if (!t) continue;
    const m = String(t).match(PR_URL_RE);
    if (m) return m[0];
  }
  return null;
}

function normFilePath(p) {
  return String(p || "").trim().replace(/^\.\//, "").replace(/^\/+/, "").replace(/\\/g, "/").toLowerCase();
}

function parseLockEntry(entry) {
  const raw = bbItemText(entry);
  if (!raw) return null;
  // Formats: "path/to/file.js (owner)", "path/to/file.js — owner", "owner: path/to/file.js", or plain "path/to/file.js"
  let file = raw;
  let owner = null;
  const paren = raw.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  const dash = !paren && raw.match(/^(.+?)\s+[—–-]\s+(.+)$/);
  const colon = !paren && !dash && raw.match(/^([^/:\s][^:]{0,40}):\s+(\S.+)$/);
  if (paren) {
    file = paren[1].trim();
    owner = paren[2].trim().replace(/^(?:worker|owner|locked\s+by)\s*[:=]?\s*/i, "").trim();
  } else if (dash) {
    file = dash[1].trim();
    owner = dash[2].trim().replace(/^(?:worker|owner|locked\s+by)\s*[:=]?\s*/i, "").trim();
  } else if (colon) {
    owner = colon[1].trim();
    file = colon[2].trim();
  }
  const norm = normFilePath(file);
  if (!norm) return null;
  return { raw, file, norm, owner };
}

function runCostUsd(r) {
  if (!r) return 0;
  if (r.costUsd != null && Number.isFinite(Number(r.costUsd))) return Number(r.costUsd);
  return Number(r.costCents || 0) / 100;
}

function pushUnique(list, id) {
  const arr = Array.isArray(list) ? list : [];
  if (id && !arr.includes(id)) arr.push(id);
  return arr;
}

function fmtTokensShort(n) {
  const v = Math.round(Number(n) || 0);
  return v >= 1e6 ? (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? (v / 1e3).toFixed(1) + "k" : String(v);
}

function normalizePolicy(value, requireHumanApproval) {
  const raw = String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (AUTONOMY_POLICIES.has(raw)) return raw;
  if (raw === "copilot") return "co_pilot";
  if (raw === "fullauto" || raw === "auto") return "full_auto";
  // Legacy missions / clients: an explicit human gate maps to co-pilot.
  if (requireHumanApproval === true) return "co_pilot";
  return "guardrailed";
}

function policyOf(m) {
  if (AUTONOMY_POLICIES.has(m.autonomyPolicy)) return m.autonomyPolicy;
  return m.requireHumanApproval ? "co_pilot" : "guardrailed";
}

function emptyBlackboard() {
  return { decisions: [], contracts: [], lockedFiles: [], fileLocks: [], findings: [], updatedAt: null };
}

function emptyIntegrationGate(baseRef = "HEAD") {
  return {
    status: "idle",
    checkedAt: null,
    baseRef,
    branchesChecked: [],
    conflicts: [],
    buildOk: null,
    summary: "",
  };
}

function normStr(v) {
  return String(v || "").trim().toLowerCase();
}

function bbItemText(item) {
  if (item == null) return "";
  if (typeof item === "string") return item.trim().slice(0, 400);
  if (typeof item === "object") {
    const t = item.text ?? item.title ?? item.decision ?? item.contract ?? item.file ?? item.path ?? item.finding ?? item.note;
    if (typeof t === "string" && t.trim()) return t.trim().slice(0, 400);
    try { return JSON.stringify(item).slice(0, 400); } catch { return ""; }
  }
  return String(item).trim().slice(0, 400);
}

function bbList(value) {
  if (value == null) return [];
  const arr = Array.isArray(value) ? value : [value];
  return arr.map(bbItemText).filter(Boolean);
}

function bbRawList(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function bbNoteKey(item) {
  if (item && typeof item === "object" && item.key) return String(item.key).trim().toLowerCase().slice(0, 60) || null;
  if (typeof item === "string") {
    const m = item.trim().match(/^\[([a-zA-Z0-9_.-]{2,40})\]\s+/);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

function bbFormatItem(item) {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const k = item.key ? "[" + item.key + "] " : "";
    return (k + bbItemText(item)).trim();
  }
  return String(item || "").trim();
}

function normalizeTypedNote(raw, section, via) {
  const typeMap = { decisions: "decision", contracts: "contract", findings: "finding" };
  if (raw && typeof raw === "object") {
    const text = bbItemText(raw);
    if (!text) return null;
    const key = raw.key ? String(raw.key).trim().slice(0, 60) : null;
    return {
      id: raw.id ? String(raw.id).slice(0, 80) : uid("bb"),
      key,
      type: raw.type ? String(raw.type).slice(0, 32) : (typeMap[section] || "note"),
      text,
      author: raw.author ? String(raw.author).slice(0, 80) : via,
      updatedAt: nowIso(),
    };
  }
  const text = bbItemText(raw);
  if (!text) return null;
  const keyMatch = text.match(/^\[([a-zA-Z0-9_.-]{2,40})\]\s+(.+)$/);
  if (keyMatch) {
    return {
      id: uid("bb"),
      key: keyMatch[1],
      type: typeMap[section] || "note",
      text: keyMatch[2].trim(),
      author: via,
      updatedAt: nowIso(),
    };
  }
  return text;
}

function ensureBlackboard(m) {
  const bb = m.blackboard && typeof m.blackboard === "object" ? m.blackboard : emptyBlackboard();
  for (const k of BLACKBOARD_KEYS) if (!Array.isArray(bb[k])) bb[k] = [];
  if (!Array.isArray(bb.fileLocks)) {
    bb.fileLocks = [];
    for (const raw of bb.lockedFiles) {
      const parsed = parseLockEntry(raw);
      if (parsed && !bb.fileLocks.some((l) => l.norm === parsed.norm)) {
        bb.fileLocks.push({
          file: parsed.file,
          norm: parsed.norm,
          owner: parsed.owner || "mission",
          workerId: null,
          acquiredAt: bb.updatedAt || nowIso(),
        });
      }
    }
  }
  if (bb.updatedAt === undefined) bb.updatedAt = null;
  m.blackboard = bb;
  return bb;
}

function syncLockedFilesStrings(bb) {
  bb.lockedFiles = (bb.fileLocks || []).map((l) => l.owner ? (l.file + " (" + l.owner + ")") : l.file);
}

// Atomic all-or-nothing file lock acquisition on a mission blackboard.
function acquireLocksAtomic(m, { files = [], owner = "mission", workerId = null } = {}) {
  const bb = ensureBlackboard(m);
  const reqs = [];
  for (const raw of (Array.isArray(files) ? files : [files])) {
    const parsed = parseLockEntry(raw);
    if (!parsed) continue;
    const effOwner = parsed.owner || owner || "mission";
    reqs.push({ file: parsed.file, norm: parsed.norm, owner: effOwner, workerId: workerId || null });
  }
  if (!reqs.length) return { ok: true, acquired: [], conflicts: [], locks: bb.fileLocks };
  const conflicts = [];
  for (const r of reqs) {
    const existing = bb.fileLocks.find((l) => l.norm === r.norm);
    if (existing && normStr(existing.owner) !== normStr(r.owner) && (!r.workerId || existing.workerId !== r.workerId)) {
      conflicts.push({ file: r.file, heldBy: existing.owner, requestedBy: r.owner });
    }
  }
  if (conflicts.length) {
    return { ok: false, acquired: [], conflicts, locks: bb.fileLocks };
  }
  const acquired = [];
  const ts = nowIso();
  for (const r of reqs) {
    const existing = bb.fileLocks.find((l) => l.norm === r.norm);
    if (existing) {
      existing.acquiredAt = ts;
      if (r.workerId) existing.workerId = r.workerId;
      acquired.push(existing);
    } else {
      const lock = { file: r.file, norm: r.norm, owner: r.owner, workerId: r.workerId, acquiredAt: ts };
      bb.fileLocks.push(lock);
      acquired.push(lock);
    }
  }
  syncLockedFilesStrings(bb);
  bb.updatedAt = ts;
  return { ok: true, acquired, conflicts: [], locks: bb.fileLocks };
}

function releaseLocksAtomic(m, { files = [], owner = null, workerId = null } = {}) {
  const bb = ensureBlackboard(m);
  const norms = new Set(
    (Array.isArray(files) ? files : [files])
      .map((f) => normFilePath(typeof f === "string" ? f : f?.file))
      .filter(Boolean)
  );
  const before = bb.fileLocks.length;
  bb.fileLocks = bb.fileLocks.filter((l) => {
    if (norms.size && !norms.has(l.norm)) return true;
    if (workerId && l.workerId && l.workerId !== workerId) return true;
    if (owner && !workerId && normStr(l.owner) !== normStr(owner)) return true;
    return false;
  });
  const released = before - bb.fileLocks.length;
  if (released > 0) {
    syncLockedFilesStrings(bb);
    bb.updatedAt = nowIso();
  }
  return { ok: true, released, locks: bb.fileLocks };
}

// Durable lessons are created lazily and kept separate from mission coordination notes.
function mergeLessons(m, value, via) {
  const bb = ensureBlackboard(m);
  let added = 0;
  for (const raw of bbRawList(value)) {
    if (raw == null) continue;
    const obj = typeof raw === "object" && !Array.isArray(raw) ? raw : { text: typeof raw === "string" ? raw : "" };
    const text = typeof obj.text === "string" ? obj.text.trim() : "";
    if (!text) continue;
    const problem = memoryProblem(text, { key: obj.key || "" });
    if (problem) {
      // Keep any earlier valid lesson with the same key and tell the supervisor why this one was ignored.
      m.lessonFeedback = [...(Array.isArray(m.lessonFeedback) ? m.lessonFeedback : []),
        { key: String(obj.key || "").slice(0, 40), problem }].slice(-5);
      continue;
    }
    let key = memoryKey(text, obj.key);
    const keyProvided = obj.keyProvided === undefined
      ? hasExplicitMemoryKey(obj.key, text)
      : obj.keyProvided === true;
    const type = ["rule", "contract", "decision", "fact", "gotcha"].includes(obj.type) ? obj.type : "fact";
    const lesson = {
      id: uid("bb"), key, keyProvided, type, text,
      ...(obj.correction === true ? { correction: true } : {}),
      why: typeof obj.why === "string" ? obj.why.trim().slice(0, 300) : "",
      author: via, updatedAt: nowIso(),
    };
    const list = Array.isArray(bb.lessons) ? bb.lessons : (bb.lessons = []);
    if (!keyProvided && list.some((x) => x && x.key === key && x.text !== text)) {
      if (list.some((x) => x && x.text === text)) continue;
      key = uniqueMemoryKey(key, text, list.map((x) => x.key));
      lesson.key = key;
    }
    const idx = list.findIndex((x) => x && x.key === key);
    if (idx >= 0) {
      lesson.id = list[idx].id || lesson.id;
      list[idx] = lesson;
    } else {
      if (list.some((x) => x && x.text === text)) continue;
      list.push(lesson);
    }
    added++;
  }
  if (added) {
    bb.lessons = bb.lessons.slice(-10);
    bb.updatedAt = nowIso();
    bb.updatedBy = via;
  }
  return added;
}

// Merge + upsert-by-key (for typed mission notes) + atomic file locks for lockedFiles.
function mergeBlackboard(m, patch = {}, via = "supervisor") {
  const bb = ensureBlackboard(m);
  let added = patch?.lessons ? mergeLessons(m, patch.lessons, via) : 0;
  const src = { ...patch };
  if (src.locked_files && !src.lockedFiles) src.lockedFiles = src.locked_files;
  if (src.note) src.findings = [...bbRawList(src.findings), ...bbRawList(src.note)];
  if (src.notes) src.findings = [...bbRawList(src.findings), ...bbRawList(src.notes)];
  for (const k of BLACKBOARD_KEYS) {
    if (k === "lockedFiles") {
      const lockItems = bbRawList(src.lockedFiles);
      if (!lockItems.length) continue;
      for (const raw of lockItems) {
        const res = acquireLocksAtomic(m, { files: [raw], owner: via });
        if (res.ok && res.acquired.length) added += 1;
      }
      continue;
    }
    const rawItems = bbRawList(src[k]);
    if (!rawItems.length) continue;
    for (const rawItem of rawItems) {
      const normalized = normalizeTypedNote(rawItem, k, via);
      if (!normalized) continue;
      const noteKey = bbNoteKey(normalized);
      if (noteKey) {
        const existingIdx = bb[k].findIndex((x) => bbNoteKey(x) === noteKey);
        if (existingIdx >= 0) {
          bb[k][existingIdx] = normalized;
          added += 1;
          continue;
        }
      }
      const textLow = bbFormatItem(normalized).toLowerCase();
      if (bb[k].some((x) => bbFormatItem(x).toLowerCase() === textLow)) continue;
      bb[k].push(normalized);
      added += 1;
    }
    if (bb[k].length > BLACKBOARD_MAX_ITEMS) bb[k] = bb[k].slice(-BLACKBOARD_MAX_ITEMS);
  }
  if (added) {
    bb.updatedAt = nowIso();
    bb.updatedBy = via;
  }
  return added;
}

function blackboardCount(bb) {
  if (!bb) return 0;
  return BLACKBOARD_KEYS.reduce((n, k) => n + (Array.isArray(bb[k]) ? bb[k].length : 0), 0);
}

function blackboardText(m) {
  const bb = ensureBlackboard(m);
  if (!blackboardCount(bb)) return "BLACKBOARD: (empty — record agreed decisions, contracts, locked files and findings with update_blackboard)";
  const lines = ["BLACKBOARD (shared mission memory — respect locked files and agreed contracts):"];
  for (const k of BLACKBOARD_KEYS) {
    if (!bb[k].length) continue;
    lines.push(k + ":");
    for (const item of bb[k]) lines.push("  - " + bbFormatItem(item));
  }
  return lines.join("\n");
}

// Concise Blackboard for supervisor prompts: newest entries first per section, hard char cap.
function cappedBlackboardText(m, maxChars = SUPERVISOR_BLACKBOARD_CAP) {
  const bb = ensureBlackboard(m);
  if (!blackboardCount(bb)) return "BLACKBOARD: (empty — record agreed decisions, contracts, locked files and findings with update_blackboard)";
  const lines = ["BLACKBOARD (shared mission memory — respect locked files and agreed contracts; newest entries first):"];
  let used = lines[0].length;
  let omitted = 0;
  for (const k of BLACKBOARD_KEYS) {
    if (!bb[k].length) continue;
    lines.push(k + ":");
    used += k.length + 2;
    const items = bb[k].slice().reverse();
    for (const item of items) {
      const line = "  - " + bbFormatItem(item).slice(0, 240);
      if (used + line.length + 1 > maxChars) { omitted += 1; continue; }
      lines.push(line);
      used += line.length + 1;
    }
  }
  if (omitted) lines.push("  … " + omitted + " older blackboard entr" + (omitted === 1 ? "y" : "ies") + " omitted");
  return lines.join("\n");
}

// Supervisor blackboard summary: newest entries first, but round-robin across sections so one
// chatty section (e.g. 40 decisions) cannot hide contracts, locked files or findings.
function balancedBlackboardText(m, maxChars) {
  const bb = ensureBlackboard(m);
  if (!blackboardCount(bb)) return "BLACKBOARD: (empty — record agreed decisions, contracts, locked files and findings with update_blackboard)";
  const queues = BLACKBOARD_KEYS.filter((k) => bb[k].length).map((k) => ({ k, items: bb[k].slice().reverse(), taken: [] }));
  let used = 120;
  let omitted = 0;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const q of queues) {
      if (q.taken.length >= q.items.length) continue;
      const line = "  - " + bbFormatItem(q.items[q.taken.length]).slice(0, 240);
      if (used + line.length + 1 > maxChars) { omitted += q.items.length - q.taken.length; q.taken.length = q.items.length; q.exhausted = true; continue; }
      q.taken.push(line);
      used += line.length + 1;
      progressed = true;
    }
  }
  const lines = ["BLACKBOARD (shared mission memory — respect locked files and agreed contracts; newest entries first):"];
  for (const q of queues) {
    lines.push(q.k + ":");
    if (q.taken.length) lines.push(...q.taken);
    else lines.push("  - (" + q.items.length + " entr" + (q.items.length === 1 ? "y" : "ies") + " omitted)");
  }
  if (omitted) lines.push("  … " + omitted + " older blackboard entr" + (omitted === 1 ? "y" : "ies") + " omitted");
  return lines.join("\n");
}

// Memory injection embeds the full blackboard; swap it for the capped newest-first summary.
function summarizeInjectedMemory(m, injected) {
  const full = blackboardText(m);
  if (!blackboardCount(m.blackboard) || !injected.includes(full)) return injected;
  return injected.replace(full, balancedBlackboardText(m, SUPERVISOR_BLACKBOARD_CAP * 2));
}

function heartbeatAgeSec(w) {
  const at = w.lastActivityAt || w.startedAt;
  if (!at) return 0;
  const end = w.finishedAt ? new Date(w.finishedAt).getTime() : Date.now();
  return Math.max(0, Math.round((end - new Date(at).getTime()) / 1000));
}

const nowIso = () => new Date().toISOString();
const uid = (prefix) => prefix + "_" + Date.now().toString(36) + "_" + crypto.randomBytes(3).toString("hex");
const clamp = (v, lo, hi, fb) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb;
};

function demoScale() {
  const s = Number(process.env.MISSION_DEMO_SCALE || process.env.PLAYBOOK_DEMO_SCALE || 1);
  return Number.isFinite(s) && s > 0 ? s : 1;
}

function extractBalancedJsonObjects(raw) {
  const found = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          found.push(raw.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return found;
}

function parseJsonDecision(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const candidates = [];
  for (const m of raw.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]) candidates.push(m[1].trim());
  }
  const firstBrace = raw.indexOf("{");
  const lastBrace = raw.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));
  // Prefer the last balanced top-level JSON object (handles prose/snippets before the final decision)
  const balanced = extractBalancedJsonObjects(raw);
  for (let i = balanced.length - 1; i >= 0; i--) candidates.push(balanced[i]);
  candidates.push(raw);
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === "object" && (Array.isArray(obj.actions) || typeof obj.summary === "string")) {
        return {
          summary: String(obj.summary || "").slice(0, 400),
          actions: Array.isArray(obj.actions) ? obj.actions : [],
        };
      }
    } catch { /* try next candidate */ }
  }
  return null;
}

// Prefer sources that contain a parseable JSON decision; otherwise the richest real text.
function pickOutput(...sources) {
  const texts = sources.map((t) => String(t || "").trim()).filter(Boolean);
  if (!texts.length) return "";
  const withJson = texts.find((t) => {
    const d = parseJsonDecision(t);
    return d && Array.isArray(d.actions) && d.actions.length > 0;
  });
  if (withJson) return withJson;
  const withAnyJson = texts.find((t) => parseJsonDecision(t));
  if (withAnyJson) return withAnyJson;
  // Combine distinct sources so prose answers are not lost.
  const uniq = [];
  for (const t of texts) if (!uniq.some((u) => u.includes(t))) uniq.push(t);
  return uniq.join("\n\n").slice(-64000);
}

function matchAgent(agents, preferredId, roleHint) {
  const list = Array.isArray(agents) ? agents : [];
  if (preferredId) {
    const exact = list.find((a) => a.id === preferredId);
    if (exact) return exact;
  }
  const active = list.filter((a) => a.rawStatus !== "paused" && a.status !== "terminated");
  const pool = active.length ? active : list;
  if (roleHint) {
    const rx = new RegExp(roleHint, "i");
    const byRole = pool.find((a) => rx.test(String(a.name || "")) || rx.test(String(a.role || "")) || rx.test(String(a.title || "")));
    if (byRole) return byRole;
  }
  return pool[0] || null;
}

function workerElapsedSec(w) {
  if (!w.startedAt) return 0;
  const end = w.finishedAt ? new Date(w.finishedAt).getTime() : Date.now();
  return Math.max(0, Math.round((end - new Date(w.startedAt).getTime()) / 1000));
}

// Drop a stray leading ". " (e.g. from joining an empty leading part with ". ").
function cleanSummary(text) {
  return String(text ?? "").replace(/^(?:\s*\.\s+)+/, "").trim();
}


function lookupTopologyForHead(topologies, id) {
  if (!id || !topologies) return null;
  try { return topologies.get(id); } catch { return null; }
}

// Node the supervisor acts as: the node stored on the mission at creation, else the topology head
// (explicit headNodeId, else the legacy guess, else the fallback). Null when there is no topology.
function supervisorNodeFor(m, topologies) {
  const topo = lookupTopologyForHead(topologies, m.topologyId);
  if (!topo) return m.supervisorNodeId || null;
  const agents = (topo.nodes || []).filter((n) => n.kind === "agent");
  if (m.supervisorNodeId && agents.some((n) => n.id === m.supervisorNodeId)) return m.supervisorNodeId;
  return resolveHeadNode(topo)?.id || null;
}

// Handbooks attach by role. Supervisors receive their head node's role handbook;
// workers explicitly assigned to a topology node receive that node's role handbook
// plus their own role handbook (deduplicated).
function handbookRoleForActor(m, actor, topo) {
  const role = actor?.role || null;
  const isSupervisor = actor?.kind === "supervisor" || role === "supervisor";
  if (!topo) return role;
  if (isSupervisor) {
    const nodeId = actor?.nodeId || supervisorNodeFor(m, null) || resolveHeadNode(topo)?.id || null;
    const node = (topo.nodes || []).find((n) => n.kind === "agent" && n.id === nodeId);
    return node?.role || role;
  }
  const node = resolveAgentNode(topo, actor);
  const nodeRole = node?.role ? slugifyRole(node.role) : null;
  const actorRole = role ? slugifyRole(role) : null;
  if (nodeRole && actorRole && nodeRole !== actorRole) return [nodeRole, actorRole];
  return nodeRole || actorRole || role;
}

function decorateMission(m) {
  const elapsedSec = m.startedAt
    ? Math.max(0, Math.round(((m.finishedAt ? new Date(m.finishedAt).getTime() : Date.now()) - new Date(m.startedAt).getTime()) / 1000))
    : 0;
  const workers = (m.workers || []).map((w) => ({
    id: w.id,
    title: w.title,
    role: w.role,
    baseType: workerBaseType(w),
    agentId: w.agentId,
    agentName: w.agentName,
    issueId: w.issueId || null,
    issueIdentifier: w.issueIdentifier || null,
    runId: w.runId || null,
    status: w.status,
    cycleSpawned: w.cycleSpawned || 1,
    iteration: w.iteration || 1,
    parentWorkerId: w.parentWorkerId || null,
    topologyNodeId: w.topologyNodeId || null,
    costUsd: Math.round(Number(w.costUsd || 0) * 10000) / 10000,
    tokens: Math.round(Number(w.tokens || 0)),
    cachedTokens: Math.round(Number(w.cachedTokens || 0)),
    output: w.output || "",
    error: w.error || null,
    startedAt: w.startedAt || null,
    finishedAt: w.finishedAt || null,
    elapsedSec: workerElapsedSec(w),
    steeredCount: w.steeredCount || 0,
    nudgeCount: w.nudgeCount || 0,
    respawnCount: w.respawnCount || 0,
    lastActivityAt: w.lastActivityAt || w.startedAt || null,
    heartbeatAgeSec: heartbeatAgeSec(w),
    stuckCount: w.stuckCount || 0,
    durationMs: workerElapsedSec(w) * 1000,
    modelTier: w.modelTier || "balanced",
    model: w.model || null,
    branch: w.branch || null,
    worktreePath: w.worktreePath || null,
    integrator: w.integrator === true,
    prUrl: isSubMission(m) || (m.rollupParent && !w.integrator) ? null : isReportOnlyAudit(m) ? null : unrejectedPr(m, w.prUrl || (isReportingWorker(w)
      ? reportingFallbackPr(m, w)
      : extractPrUrl(stripToolOutputLines(w.output)))),
    diffSummary: w.diffSummary && typeof w.diffSummary === "object" ? {
      changedFiles: Array.isArray(w.diffSummary.changedFiles) ? w.diffSummary.changedFiles.slice(0, 50) : [],
      insertions: Number(w.diffSummary.insertions || 0),
      deletions: Number(w.diffSummary.deletions || 0),
      branch: w.diffSummary.branch || w.branch || null,
      diffStat: typeof w.diffSummary.diffStat === "string" ? w.diffSummary.diffStat.slice(0, 8000) : "",
    } : null,
    diffStat: diffStatOf(w.diffSummary),
    stdoutTail: "",
    stderrTail: "",
    lockConflicts: Array.isArray(w.lockConflicts) ? w.lockConflicts.slice(-20) : [],
    selfCheck: w.selfCheck && typeof w.selfCheck === "object" ? {
      status: w.selfCheck.status || "missing",
      items: Array.isArray(w.selfCheck.items) ? w.selfCheck.items.slice(0, 12) : [],
      passed: Number(w.selfCheck.passed || 0),
      failed: Number(w.selfCheck.failed || 0),
      reported: Number(w.selfCheck.reported || 0),
      missingIds: Array.isArray(w.selfCheck.missingIds) ? w.selfCheck.missingIds : [],
      nudged: Boolean(w.selfCheck.nudged),
      at: w.selfCheck.at || null,
      expected: Array.isArray(w.selfCheck.expected) ? w.selfCheck.expected.slice(0, 40) : null,
    } : null,
    selfCheckPending: Boolean(w.selfCheckNudges && (w._selfCheckNudgedIteration == null || w._selfCheckNudgedIteration === (w.iteration || 1)) && (ACTIVE_WORKER.has(w.status) || w.status === "stuck")),
  }));
  return {
    id: m.id,
    title: m.title,
    goal: m.goal,
    status: m.status,
    adapterMode: m.adapterMode,
    supervisorAgentId: m.supervisorAgentId || null,
    supervisorAgentName: m.supervisorAgentName || "Supervisor",
    workerAgentIds: Array.isArray(m.workerAgentIds) ? m.workerAgentIds : [],
    budgetCapUsd: m.budgetCapUsd,
    maxTokens: Number(m.maxTokens || 0) || null,
    supervisorMode: normalizeSupervisorMode(m.supervisorMode),
    supervisorModeActive: resolveSupervisorMode(m),
    supervisorApiConfigured: supervisorApiConfigured(),
    supervisorTokens: Math.round(Number(m._supervisorTokens || 0)),
    unattachedTokens: Math.round(Number(m._unattachedTokens || 0)),
    supervisorIssueIds: Array.isArray(m.supervisorIssueIds) ? m.supervisorIssueIds : [],
    maxCycles: m.maxCycles,
    maxWorkers: m.maxWorkers,
    requireHumanApproval: Boolean(m.requireHumanApproval),
    autonomyPolicy: policyOf(m),
    stuckTimeoutSec: m.stuckTimeoutSec || DEFAULT_STUCK_TIMEOUT_SEC,
    lastSupervisorOutput: m.lastSupervisorOutput || "",
    topologyId: m.topologyId || null,
    supervisorNodeId: m.supervisorNodeId || null,
    projectScopeId: m.projectScopeId || null,
    projectIds: Array.isArray(m.projectIds) ? m.projectIds.filter(Boolean).map(String) : [],
    topologyName: null,
    memoryBadges: [],
    blackboard: (() => { const bb = m.blackboard || emptyBlackboard(); return { ...emptyBlackboard(), ...bb, count: blackboardCount(bb) }; })(),
    cycle: m.cycle || 0,
    costUsd: Math.round(Number(m.costUsd || 0) * 10000) / 10000,
    tokens: Math.round(Number(m.tokens || 0)),
    cachedTokens: Math.round(Number(m.cachedTokens || 0)),
    totalTokens: Math.round(Number(m.tokens || 0) + Number(m.cachedTokens || 0)),
    prUrl: displayedPr(m, workers),
    fileLockConflicts: Array.isArray(m.fileLockConflicts) ? m.fileLockConflicts.slice(-40) : [],
    resumedCount: m.resumedCount || 0,
    resumedAt: m.resumedAt || null,
    baseRef: m.integrationGate?.baseRef || m.baseRef || null,
    createdAt: m.createdAt,
    startedAt: m.startedAt,
    finishedAt: m.finishedAt || null,
    elapsedSec,
    error: m.error || null,
    summary: m.summary || "",
    result: (() => { const r = missionResultOf(m); return r ? r.text : null; })(),
    resultSource: (() => { const r = missionResultOf(m); return r ? r.source : null; })(),
    resultExcerpt: (() => { const r = missionResultOf(m); return r ? resultExcerpt(r.text) : ""; })(),
    workers,
    decisions: (m.decisions || []).slice(-60).map((d) => (d && typeof d.summary === "string" ? { ...d, summary: cleanSummary(d.summary) || d.summary } : d)),
    escalation: m.escalation || null,
    supervisorBusy: Boolean(m.supervisorRun && ACTIVE_WORKER.has(m.supervisorRun.status)),
    parentMissionId: m.parentMissionId || null,
    pipelineRunId: m.pipelineRunId || null,
    pipelineStepId: m.pipelineStepId || null,
    // Trigger bookkeeping: overlap checks, queue draining and event loop guards read these.
    triggerId: m.triggerId || null,
    triggerRunId: m.triggerRunId || null,
    triggerChainDepth: Number(m.triggerChainDepth || 0) || 0,
    triggerChainIds: Array.isArray(m.triggerChainIds) ? [...m.triggerChainIds] : [],
    reviewOnly: m.reviewOnly === true,
    ...(m.review ? { review: m.review } : {}),
    followUp: Boolean(m.followUp),
    inputs: m.inputs ? { ...m.inputs } : null,
    parentMission: (() => {
      if (!m.parentMissionId) return null;
      const p = allMissionsOnDisk().find((x) => x.id === m.parentMissionId);
      return p ? { id: p.id, title: p.title, status: p.status } : { id: m.parentMissionId, title: null, status: "deleted" };
    })(),
    domain: m.domain || null,
    childMissionIds: Array.isArray(m.childMissionIds) ? m.childMissionIds : [],
    childMissions: (Array.isArray(m.childMissionIds) ? m.childMissionIds : []).map((cid) => {
      const c = allMissionsOnDisk().find((x) => x.id === cid);
      if (!c) return null;
      const branches = [...new Set((c.workers || []).map((w) => w.branch).filter(Boolean))];
      if (c.integration?.branch) branches.push(c.integration.branch);
      return {
        id: c.id, title: c.title, status: c.status, followUp: Boolean(c.followUp), createdAt: c.createdAt,
        subMission: isSubMission(c), domain: c.domain || null, branches,
        summary: String(c.summary || "").slice(0, 300),
      };
    }).filter(Boolean),
    subMission: isSubMission(m),
    rollupParent: Boolean(m.rollupParent),
    integration: m.integration ? { ...m.integration } : null,
    requireIntegrationGate: m.requireIntegrationGate !== false,
    repoPath: m.repoPath || null,
    targetNode: m.targetNode ? String(m.targetNode) : "auto",
    integrationGate: m.integrationGate || emptyIntegrationGate(),
    cycleMetrics: Array.isArray(m.cycleMetrics) ? m.cycleMetrics.slice(-60) : [],
    mailbox: Array.isArray(m.mailbox) ? m.mailbox.slice(-80) : [],
    archived: m.archived === true,
    archivedAt: m.archived === true ? (m.archivedAt || null) : null,
  };
}

// ---------- Mission result ----------
// The supervisor's final report lives in the complete action ({ type: "complete", result }).
// lastSupervisorOutput keeps only the last 4000 chars, so the JSON may be cut at the front;
// fall back to a string scan for "result" after the complete action.
function decodeJsonString(s) {
  try { return JSON.parse('"' + s + '"'); } catch { return String(s).replace(/\\n/g, "\n"); }
}

function completeResultFromOutput(text) {
  const raw = String(text || "");
  if (!raw.trim()) return null;
  const decision = parseJsonDecision(raw);
  if (decision) {
    const acts = Array.isArray(decision.actions) ? decision.actions : [];
    for (let i = acts.length - 1; i >= 0; i--) {
      const a = acts[i];
      if (!a || a.type !== "complete") continue;
      for (const k of ["result", "report", "output", "finalReport"]) {
        if (typeof a[k] === "string" && a[k].trim()) return a[k].trim();
      }
    }
  }
  const idx = raw.search(/"type"\s*:\s*"complete"/);
  const scope = idx >= 0 ? raw.slice(idx) : raw;
  const m = scope.match(/"result"\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (m && (idx >= 0 || /"actions"/.test(raw))) {
    const v = decodeJsonString(m[1]).trim();
    if (v) return v;
  }
  return null;
}

const SUMMARY_FIELDS = [
  "id", "title", "goal", "status", "adapterMode", "supervisorAgentId", "supervisorAgentName",
  "budgetCapUsd", "maxTokens", "supervisorMode", "supervisorModeActive", "maxCycles", "maxWorkers",
  "requireHumanApproval", "autonomyPolicy", "topologyId", "topologyName", "supervisorNodeId",
  "projectScopeId", "projectIds", "projects", "cycle", "costUsd", "tokens", "cachedTokens", "totalTokens",
  "prUrl", "baseRef", "createdAt", "startedAt", "finishedAt", "elapsedSec", "error", "summary",
  "result", "resultSource", "resultExcerpt", "escalation", "supervisorBusy", "parentMissionId",
  "pipelineRunId", "pipelineStepId", "followUp", "parentMission", "domain", "childMissionIds",
  "childMissions", "repoPath", "targetNode", "archived", "archivedAt",
];

// The engine registers its in-memory view here so parent/child lookups do not
// re-read and re-parse every mission row from SQLite on each decorated mission.
let allMissionsProvider = null;

function allMissionsOnDisk() {
  if (allMissionsProvider) return allMissionsProvider();
  openDatabase();
  const raw = readJson(FILE, []);
  const hot = Array.isArray(raw) ? raw : [];
  return hot.concat(readMissionArchive());
}

const FINISHED_MISSION = new Set(["done", "failed", "stopped", "cancelled", "budget_stopped", "error"]);

// Returns { text, source } where source is stored | supervisor | summary | error | output.
function missionResultOf(m) {
  if (typeof m.result === "string" && m.result.trim()) return { text: m.result.trim(), source: "stored" };
  if (!FINISHED_MISSION.has(m.status)) return null;
  const fromOut = completeResultFromOutput(m.lastSupervisorOutput);
  if (fromOut) return { text: fromOut, source: "supervisor" };
  const summary = String(m.summary || "").trim();
  if (summary && !/^[{`]/.test(summary)) return { text: summary, source: "summary" };
  if (m.error) return { text: String(m.error), source: "error" };
  const out = String(m.lastSupervisorOutput || "").trim();
  if (out && !parseJsonDecision(out) && !/^[{`]/.test(out)) return { text: out, source: "output" };
  if (summary) return { text: summary, source: "summary" };
  return null;
}

function resultExcerpt(text, max = 180) {
  const plain = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^\s*\|?[\s:|-]*-{2,}[\s:|-]*\|?\s*$/gm, " ")
    .replace(/\|/g, " ")
    .replace(/[#>*_`|]+/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? plain.slice(0, max - 1) + "…" : plain;
}

// ---------- Supervisor context helpers ----------
const TITLE_STOP_WORDS = new Set(["and", "the", "a", "an", "to", "one", "for", "of", "on", "onto", "with", "in"]);

function titleTokens(title) {
  return new Set(String(title || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ")
    .filter((t) => t && !TITLE_STOP_WORDS.has(t)));
}

// Jaccard similarity of significant title words: "Frontend: Live Log, Steer, and Node Controls" vs
// "Frontend: Live log, diff/PR, steer, node controls" scores 0.75.
function titleSimilarity(a, b) {
  const A = titleTokens(a);
  const B = titleTokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter += 1;
  return inter / (A.size + B.size - inter);
}

function oneLine(text, max) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

// Short result for the ledger: the last substantive line of the worker output (or its error).
function workerResultLine(w) {
  if (w.error && !DONE_WORKER.has(w.status)) return "error: " + oneLine(w.error, 140);
  if (workerBaseType(w) === "review" && DONE_WORKER.has(w.status)) {
    const review = extractReview(w.output);
    if (review) return compactReview(review).replace(/\|/g, "/");
    const text = oneLine(w.output, 1000000);
    if (text) return "Reviewer verdict: not found. " + (text.length > 1200 ? text.slice(0, 500) + " … " + text.slice(-700) : text);
  }
  const lines = String(w.output || "").split("\n").map((l) => l.trim()).filter((l) => l && !/^[-=\x60*#\s]+$/.test(l));
  if (!lines.length) return w.error ? "error: " + oneLine(w.error, 140) : "-";
  return oneLine(lines[lines.length - 1], 140);
}

function unrejectedPr(m, url) {
  if (!url) return null;
  return (m._rejectedPrUrls || []).includes(String(url).toLowerCase()) ? null : url;
}

function displayedPr(m, workers = m.workers || []) {
  if (isReportOnlyAudit(m)) return null;
  // Sub-missions never own a PR; their branches roll up into the parent's single PR.
  if (isSubMission(m)) return null;
  // A parent with sub-missions only owns the integrator's PR.
  if (m.rollupParent) {
    const url = m.integration?.prUrl || workers.filter((w) => w.integrator).map((w) => w.prUrl).filter(Boolean).slice(-1)[0] || null;
    return unrejectedPr(m, url);
  }
  const rejected = new Set((m._rejectedPrUrls || []).map((u) => String(u).toLowerCase()));
  const allowedUrl = (u) => (u && !rejected.has(String(u).toLowerCase()) ? u : null);
  const known = allowedUrl(m.prUrl) || workers.map((w) => allowedUrl(w.prUrl)).filter(Boolean).slice(-1)[0];
  if (known) return known;
  const fallback = allowedUrl(extractPrUrl(stripToolOutputLines(m.summary), stripToolOutputLines(m.lastSupervisorOutput)));
  if (fallback && workers.length && workers.every(isReportingWorker)) {
    const declared = (String(m.goal || "").split("BEGIN UNTRUSTED PR TITLE")[0].match(new RegExp(PR_URL_RE.source, "gi")) || []);
    return declared.some((u) => u.toLowerCase() === fallback.toLowerCase()) ? fallback : null;
  }
  return fallback || null;
}

function isReportingWorker(w) {
  return w.role === "reviewer" || w.role === "researcher";
}

function reportingFallbackPr(m, w) {
  const url = extractPrUrl(w.output);
  if (!url) return null;
  const declared = String(m.goal || "").split("BEGIN UNTRUSTED PR TITLE")[0].match(new RegExp(PR_URL_RE.source, "gi")) || [];
  const allowed = [...declared, m.prUrl, ...(m.workers || []).filter((x) => !isReportingWorker(x)).map((x) => x.prUrl)]
    .filter(Boolean).map((u) => String(u).toLowerCase());
  const found = String(w.output || "").match(new RegExp(PR_URL_RE.source, "gi")) || [];
  return found.find((u) => allowed.includes(u.toLowerCase())) || null;
}

function missionPrUrl(m) {
  return displayedPr(m);
}

function isActiveWorker(w) {
  return ACTIVE_WORKER.has(w.status) || w.status === "stuck";
}

function viewPr(url, cwd) {
  return new Promise((resolve) => {
    const opts = {
      timeout: 10000,
      maxBuffer: 2 * 1024 * 1024,
      env: buildAgentEnv({ baseEnv: process.env }),
    };
    if (cwd && fs.existsSync(cwd)) opts.cwd = cwd;
    execFile("gh", ["pr", "view", url, "--json", "state,headRefName,createdAt,mergedAt,files,commits"], opts, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(String(stdout))); } catch { resolve(null); }
    });
  });
}

// Reject PRs that clearly do not belong to this mission: closed PRs, PRs already owned by
// another mission, PRs merged before this mission started, or pre-existing PRs on a foreign branch.
export function isForeignOrStalePr(m, check, { otherMissionPrs = null } = {}) {
  if (!m || !check || !check.url) return false;
  const lower = String(check.url).toLowerCase();
  if (m.reviewOnly === true) return false;
  const goal = String(m.goal || "").split("BEGIN UNTRUSTED PR TITLE")[0];
  const declared = (goal.match(new RegExp(PR_URL_RE.source, "gi")) || []).map((u) => u.toLowerCase());
  if (declared.includes(lower)) return false;
  const ownCreated = Date.parse(check.createdAt || "");
  const missionStarted = Date.parse(m.createdAt || "");
  const ownPr = Boolean(check.headRefName)
    && (m.workers || []).some((w) => w.branch && w.branch === check.headRefName)
    && Number.isFinite(ownCreated) && Number.isFinite(missionStarted)
    && ownCreated >= missionStarted - 60_000;
  if (otherMissionPrs && otherMissionPrs.has(lower) && !ownPr) return true;

  const state = String(check.state || "").toUpperCase();
  if (state === "CLOSED") return true;

  const workerBranches = new Set((m.workers || []).map((w) => w.branch).filter(Boolean));
  const head = check.headRefName ? String(check.headRefName) : "";
  const headMatchesWorker = Boolean(head && workerBranches.has(head));
  const missionCreatedMs = Date.parse(m.createdAt || "");
  const prCreatedMs = Date.parse(check.createdAt || "");
  const prMergedMs = Date.parse(check.mergedAt || "");

  if (state === "MERGED") {
    if (Number.isFinite(missionCreatedMs) && Number.isFinite(prMergedMs) && prMergedMs < missionCreatedMs) {
      return true;
    }
    if (Number.isFinite(missionCreatedMs) && Number.isFinite(prCreatedMs) && prCreatedMs < missionCreatedMs - 60_000 && !headMatchesWorker) {
      return true;
    }
    if (!Number.isFinite(prCreatedMs) && !Number.isFinite(prMergedMs) && head && workerBranches.size > 0 && !headMatchesWorker) {
      return true;
    }
  }
  if (Number.isFinite(missionCreatedMs) && Number.isFinite(prCreatedMs) && prCreatedMs < missionCreatedMs - 120_000 && !headMatchesWorker) {
    return true;
  }
  return false;
}

export const MISSION_PAGE_DEFAULT = 100;
export const MISSION_PAGE_MAX = 500;

export function createMissions({ memory, refresh, topologies = null, memoryScopes = null, memoryRetro = null, projects = null, checkSuggestions = null, roles = null }) {
  const baseTypeOf = (w) => workerBaseType(w, roles);
  const isCodeWorker = (w) => baseTypeOf(w) === "code";
  const isReviewWorker = (w) => baseTypeOf(w) === "review";

  function listValidRoles() {
    return roles?.list ? roles.list() : [...FALLBACK_ROLES.values()];
  }

  function resolveRoleDef(rawRole) {
    if (!rawRole) return null;
    if (roles?.resolve) return roles.resolve(rawRole);
    const slug = slugifyRole(rawRole);
    return FALLBACK_ROLES.get(slug) || null;
  }
  let projectsRef = projects;
  function setProjects(p) { projectsRef = p; }

  function rulesForMission(m) {
    if (!m || !projectsRef || typeof projectsRef.get !== "function") return null;
    const id = Array.isArray(m.projectIds) ? m.projectIds.find(Boolean) : null;
    if (!id) return null;
    let project = null;
    try { project = projectsRef.get(id); } catch { return null; }
    const rules = project?.rules || null;
    return projectRulesActive(rules) ? rules : null;
  }

  function finishWorkerPrompt(m, body, selfCheckBlock, footer, cap) {
    const rules = rulesForMission(m);
    if (!rules) {
      if (!selfCheckBlock) return (body + "\n" + footer).slice(0, cap);
      return fitSelfCheckPrompt(body, selfCheckBlock, footer, cap);
    }
    const fullBlock = renderProjectRulesBlock(rules);
    const reserve = Math.min(fullBlock.length + 2, Math.floor(cap / 3));
    const innerCap = Math.max(0, cap - reserve);
    const inner = !selfCheckBlock
      ? (body + "\n" + footer).slice(0, innerCap)
      : fitSelfCheckPrompt(body, selfCheckBlock, footer, innerCap);
    return applyProjectRulesPrompt(inner, rules, cap);
  }
  let triggersRef = null;
  function setTriggers(t) { triggersRef = t; }
  let missions = null;
  let archiveCache = null;
  allMissionsProvider = () => load().concat(loadArchive());
  let timer = null;
  const missionTickGuard = createMissionTickGuard();

  function loadArchive() {
    if (archiveCache) return archiveCache;
    openDatabase();
    archiveCache = readMissionArchive();
    return archiveCache;
  }

  function writeArchive(list) {
    const next = (Array.isArray(list) ? list : []).map((item) => ({
      ...item,
      archived: true,
      archivedAt: item.archivedAt || nowIso(),
    }));
    writeMissionArchive(next);
    archiveCache = next;
  }

  function findRawWithSource(id) {
    const hot = load().find((x) => x.id === id);
    if (hot) return { mission: hot, archived: false };
    const arch = loadArchive().find((x) => x.id === id);
    if (arch) return { mission: arch, archived: true };
    return null;
  }

  function load() {
    if (missions) return missions;
    openDatabase();
    const raw = readJson(FILE, []);
    missions = Array.isArray(raw) ? raw : [];
    for (const item of missions) item.archived = false;
    return missions;
  }

  function save() {
    if (!missions) return;
    for (const item of missions) item.archived = false;
    writeJson(FILE, missions);
  }

  function lookupTopology(id) {
    if (!id || !topologies) return null;
    try { return topologies.get(id); } catch { return null; }
  }

  function lookupScope(id) {
    if (!id || !memoryScopes) return null;
    try { return memoryScopes.get(id); } catch { return null; }
  }

  function liveRunPreviews(ids) {
    const want = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!want.length) return new Map();
    try {
      const adapter = getActiveAdapter();
      if (adapter && typeof adapter.getRunPreview === "function") return adapter.getRunPreview(want);
    } catch { /* fall through to the last snapshot */ }
    const map = new Map();
    for (const run of memory.state?.runs || []) {
      if (run?.id && want.includes(String(run.id))) map.set(String(run.id), run);
    }
    return map;
  }

  function overlayPreviews(view, previews, rejectedPrUrls = []) {
    if (!view?.workers) return view;
    view.workers = view.workers.map((w) => {
      const run = w.runId && previews ? previews.get(String(w.runId)) : null;
      if (!run) {
        return {
          ...w,
          stdoutTail: w.stdoutTail || "",
          stderrTail: w.stderrTail || "",
          diffStat: w.diffStat || diffStatOf(w.diffSummary),
        };
      }
      const diffSummary = w.diffSummary || (run.diffSummary && typeof run.diffSummary === "object" ? {
        changedFiles: Array.isArray(run.diffSummary.changedFiles) ? run.diffSummary.changedFiles.slice(0, 50) : [],
        insertions: Number(run.diffSummary.insertions || 0),
        deletions: Number(run.diffSummary.deletions || 0),
        branch: run.diffSummary.branch || run.branch || w.branch || null,
        diffStat: typeof run.diffSummary.diffStat === "string" ? run.diffSummary.diffStat : "",
      } : null);
      return {
        ...w,
        branch: w.branch || run.branch || null,
        prUrl: w.prUrl || (run.prUrl && !rejectedPrUrls.includes(String(run.prUrl).toLowerCase()) ? run.prUrl : null),
        stdoutTail: typeof run.stdoutTail === "string" ? run.stdoutTail : "",
        stderrTail: typeof run.stderrTail === "string" ? run.stderrTail : "",
        diffSummary,
        diffStat: run.diffStat || diffStatOf(diffSummary),
      };
    });
    return view;
  }

  function missionRepos(m, projMap) {
    const repos = [];
    try {
      const projects = projMap ? [...projMap.values()] : (projectsRef?.list?.() || []);
      for (const p of projects) {
        if ((m.projectIds || []).includes(p.id)) {
          for (const r of p.repos || []) if (r?.slug) repos.push(String(r.slug).toLowerCase());
        }
      }
    } catch {}
    return repos;
  }

  function prRepo(url) {
    return String(url || "").split("/").slice(3, 5).join("/").toLowerCase();
  }

  function declaredPrUrls(m) {
    const goal = String(m.goal || "").split("BEGIN UNTRUSTED PR TITLE")[0];
    return (goal.match(new RegExp(PR_URL_RE.source, "gi")) || []).map((u) => u.toLowerCase());
  }

  function verifiedOwnPr(m, lower) {
    const c = m.prCheck;
    if (!c || String(c.url || "").toLowerCase() !== lower) return false;
    const created = Date.parse(c.createdAt || "");
    const started = Date.parse(m.createdAt || "");
    return Boolean(c.headRefName) && (m.workers || []).some((w) => w.branch && w.branch === c.headRefName)
      && Number.isFinite(created) && Number.isFinite(started) && created >= started - 60_000;
  }

  function otherMissionPrUrls(m) {
    const out = new Set();
    const all = load().concat(loadArchive());
    const mine = Date.parse(m.createdAt || "");
    for (const other of all) {
      if (!other || other.id === m.id || other.reviewOnly === true) continue;
      // Preserve the original owner's PR even if a later mission stored the same URL.
      const theirs = Date.parse(other.createdAt || "");
      if (Number.isFinite(mine) && Number.isFinite(theirs) && theirs > mine) continue;
      if (other.prUrl) out.add(String(other.prUrl).toLowerCase());
      for (const w of other.workers || []) {
        if (w?.prUrl) out.add(String(w.prUrl).toLowerCase());
      }
    }
    return out;
  }

  function rejectMissionPr(m, url) {
    if (!m || !url) return;
    const lower = String(url).toLowerCase();
    if (!Array.isArray(m._rejectedPrUrls)) m._rejectedPrUrls = [];
    if (!m._rejectedPrUrls.includes(lower)) m._rejectedPrUrls.push(lower);
    if (m.prUrl && String(m.prUrl).toLowerCase() === lower) m.prUrl = null;
    if (m.prCheck?.url && String(m.prCheck.url).toLowerCase() === lower) m.prCheck = null;
    for (const w of m.workers || []) {
      if (w?.prUrl && String(w.prUrl).toLowerCase() === lower) w.prUrl = null;
    }
  }

  // Only attach PRs that belong to this mission; a link merely mentioned in a report or tool output is not enough.
  function detectedWorkerPr(m, w, ...texts) {
    if (isReportOnlyAudit(m)) return null;
    if (isSubMission(m)) return null;
    if (m.rollupParent && !w?.integrator) return null;
    const repos = missionRepos(m);
    const declared = declaredPrUrls(m);
    const rejected = new Set((m._rejectedPrUrls || []).map((u) => String(u).toLowerCase()));
    const ownedByOther = m.reviewOnly === true ? null : otherMissionPrUrls(m);
    const reporting = w.role === "reviewer" || w.role === "researcher";
    const known = [m.prUrl, ...(m.workers || [])
      .filter((x) => x.role !== "reviewer" && x.role !== "researcher").map((x) => x.prUrl)]
      .filter(Boolean).map((u) => String(u).toLowerCase());
    let contested = null;
    for (const t of texts) {
      if (!t) continue;
      const cleaned = stripToolOutputLines(t);
      if (!cleaned) continue;
      for (const url of cleaned.match(new RegExp(PR_URL_RE.source, "gi")) || []) {
        const lower = url.toLowerCase();
        if (rejected.has(lower)) continue;
        if (repos.length && !repos.includes(prRepo(url)) && !declared.includes(lower)) continue;
        if (ownedByOther && ownedByOther.has(lower) && !declared.includes(lower) && !verifiedOwnPr(m, lower)) {
          if (!reporting && !contested) contested = url;
          continue;
        }
        if (reporting) {
          if (declared.length) { if (declared.includes(lower)) return url; continue; }
          if (known.includes(lower) || m.reviewOnly === true) return url;
          continue;
        }
        return url;
      }
    }
    // A contested URL is provisional until refreshPrCheck checks its branch and creation time.
    return !m.prUrl ? contested : null;
  }

  function filterDisplayedPrs(m, view, projMap) {
    const audit = isReportOnlyAudit(m);
    if (!audit && m.reviewOnly !== true && ["running", "queued", "waiting_human", "starting"].includes(m.status)
        && (view.prUrl || (view.workers || []).some((w) => w.prUrl))) {
      const declared = declaredPrUrls(m);
      const rejected = new Set((m._rejectedPrUrls || []).map((u) => String(u).toLowerCase()));
      const foreign = otherMissionPrUrls(m);
      const blocked = (u) => {
        if (!u) return false;
        const lower = String(u).toLowerCase();
        return rejected.has(lower) || (foreign.has(lower) && !declared.includes(lower) && !verifiedOwnPr(m, lower));
      };
      let removed = false;
      for (const w of view.workers || []) {
        if (blocked(w.prUrl)) { w.prUrl = null; removed = true; }
      }
      if (blocked(view.prUrl)) {
        view.prUrl = (view.workers || []).map((w) => w.prUrl).filter(Boolean).slice(-1)[0] || null;
        removed = true;
      }
      if (removed && view.prCheck && blocked(view.prCheck.url)) view.prCheck = null;
    }
    const repos = audit ? [] : missionRepos(m, projMap);
    if (!audit && !repos.length) return view;
    const declared = declaredPrUrls(m);
    const ok = (u) => !u || (!audit && (repos.includes(prRepo(u)) || declared.includes(String(u).toLowerCase())));
    for (const w of view.workers || []) if (!ok(w.prUrl)) w.prUrl = null;
    if (!ok(view.prUrl)) view.prUrl = (view.workers || []).map((w) => w.prUrl).filter(Boolean).slice(-1)[0] || null;
    return view;
  }

  function projectMap() {
    if (!projectsRef || typeof projectsRef.list !== "function") return null;
    return new Map(projectsRef.list().map((p) => [p.id, p]));
  }

  function attachProjects(view, m, projMap) {
    if (!projectsRef) {
      view.projects = [];
      return;
    }
    const inferred = projectsRef.inferProjectIdsForMission(m);
    if (inferred.length) view.projectIds = inferred;
    const map = projMap || projectMap() || new Map();
    view.projects = (view.projectIds || []).map((pid) => {
      const p = map.get(pid);
      return p ? { id: p.id, name: p.name, color: p.color } : { id: pid, name: pid, color: "#ff5500" };
    });
  }

  function present(m, previews, projMap) {
    const view = decorateMission(m);
    const topo = lookupTopology(m.topologyId);
    view.supervisorNodeId = supervisorNodeFor(m, topologies);
    view.topologyName = topo?.name || null;
    attachProjects(view, m, projMap);
    if (!topo) {
      view.memoryBadges = [];
    } else {
      const badges = new Map();
      for (const node of topo.nodes || []) {
        if (node.kind !== "agent") continue;
        const described = describeNodeLinks(topo, node, { projectScopeId: m.projectScopeId, missionId: m.id });
        for (const mem of described.memories) {
          const prev = badges.get(mem.scopeId);
          badges.set(mem.scopeId, {
            scopeId: mem.scopeId,
            scopeType: mem.scopeType,
            label: mem.label,
            access: prev?.access === "RW" || mem.access === "RW" ? "RW" : "R",
          });
        }
      }
      view.memoryBadges = [...badges.values()];
    }
    const ids = (m.workers || []).map((w) => w.runId);
    return filterDisplayedPrs(m, overlayPreviews(view, previews || liveRunPreviews(ids), m._rejectedPrUrls || []), projMap);
  }

  function supervisorActor(m) {
    return { kind: "supervisor", role: "supervisor", label: m.supervisorAgentName || "Supervisor", nodeId: supervisorNodeFor(m, topologies) };
  }

  function formatMemoryBlock(m, mem) {
    const tag = (mem.access === "RW" ? "[READ/WRITE]" : "[READ-ONLY]") + " scopeId=" + mem.scopeId;
    if (mem.scopeType === "mission") return tag + "\n" + blackboardText(m);
    const scope = lookupScope(mem.scopeId);
    const title = (scope?.name || mem.label || mem.scopeId) + (scope?.description ? " — " + scope.description : "");
    const items = Array.isArray(scope?.items) ? scope.items.slice(-12) : [];
    const body = items.length
      ? items.map((entry) => "- " + (entry.key ? entry.key + ": " : "") + entry.text).join("\n")
      : "(empty)";
    return tag + "\n" + title + "\n" + body;
  }

  // Callers that identify the supervisor only by role (memory tools, writes, peer messages)
  // still act as the node stored on the mission.
  function withSupervisorNode(m, actor) {
    if (!actor || !(actor.kind === "supervisor" || actor.role === "supervisor")) return actor;
    const topo = lookupTopology(m.topologyId);
    if (!topo) return actor;
    if (actor.nodeId && (topo.nodes || []).some((n) => n.kind === "agent" && n.id === actor.nodeId)) return actor;
    const nodeId = supervisorNodeFor(m, topologies);
    return nodeId ? { ...actor, nodeId } : actor;
  }

  function resolveScopesForActor(m, inputActor, textHint = "") {
    const actor = withSupervisorNode(m, inputActor);
    const topo = lookupTopology(m.topologyId);
    let described = null;
    if (topo) {
      const node = resolveAgentNode(topo, actor);
      described = describeNodeLinks(topo, node, { projectScopeId: m.projectScopeId, missionId: m.id });
    }
    const resolvedScopes = resolveActorScopes({
      memoryScopes,
      describedMemories: described?.node ? described.memories : null,
      mission: m,
      projects: projectsRef,
      role: handbookRoleForActor(m, actor, topo),
      textHint,
    });
    return { topo, described, resolvedScopes };
  }

  function allowedScopeIdsForActor(missionId, actor = {}) {
    const m = load().find((x) => x.id === missionId);
    if (!m) return null;
    const { resolvedScopes } = resolveScopesForActor(m, actor);
    return resolvedScopes.map((r) => r.scope.id);
  }

  function buildTopologyHeader(topo, described) {
    if (!topo) return "";
    const lines = ["TOPOLOGY SUMMARY: " + (topo.name || topo.id)];
    const agents = (topo.nodes || []).filter((n) => n.kind === "agent").map((n) => n.label).join(", ");
    lines.push("Agents: " + (agents || "none"));
    if (!described?.node) {
      lines.push("No topology node matched this role.");
      return lines.join("\n");
    }
    lines.push("You are: " + described.node.label + " (" + (described.node.role || "agent") + ")");
    lines.push("Control links: " + (described.controls.length ? described.controls.map((c) => c.fromLabel + " → " + c.toLabel).join("; ") : "none"));
    lines.push("Peer channels: " + (described.peers.length ? described.peers.map((p) => p.aLabel + " ↔ " + p.bLabel).join("; ") : "none"));
    return lines.join("\n");
  }

  // Strategy C (supervisor) / Strategy B+A (worker) context assembly.
  function renderMemoryInjection(m, actor, { taskPrompt = "", toolsAvailable = null } = {}) {
    if (!memoryScopes) return null;
    const { topo, described, resolvedScopes } = resolveScopesForActor(m, actor, (m.title || "") + " " + (m.goal || "") + " " + taskPrompt);
    const topoHeader = buildTopologyHeader(topo, described);
    const isSupervisor = actor?.kind === "supervisor" || actor?.role === "supervisor";
    const ctx = isSupervisor
      ? buildSupervisorMemoryContext({ memoryScopes, resolvedScopes, mission: m })
      : buildWorkerMemoryContext({
          memoryScopes,
          resolvedScopes,
          role: actor?.role || "coder",
          mission: m,
          taskPrompt,
          toolsAvailable: toolsAvailable != null ? toolsAvailable : supportsMemoryTools(m.adapterMode || "local"),
        });
    const parts = [topoHeader, ctx.text].filter(Boolean);
    return parts.length ? parts.join("\n\n") : null;
  }

  function isMissionScopeId(scopeId, m) {
    const id = String(scopeId || "");
    return id === "mission" || id === "blackboard" || id === m.id;
  }

  function accessOn(m, inputActor, scopeId) {
    const actor = withSupervisorNode(m, inputActor);
    const topo = lookupTopology(m.topologyId);
    if (!topo) return isMissionScopeId(scopeId, m) ? "RW" : null;
    const described = describeNodeLinks(topo, resolveAgentNode(topo, actor), { projectScopeId: m.projectScopeId, missionId: m.id });
    let found = null;
    for (const mem of described.memories) {
      const match = mem.scopeId === scopeId || (mem.scopeType === "mission" && isMissionScopeId(scopeId, m));
      if (!match) continue;
      if (mem.access === "RW") return "RW";
      found = "R";
    }
    return found;
  }

  function actorFromAction(m, act) {
    if (act?.nodeId || act?.role || act?.label) {
      return {
        kind: act.kind || (String(act.role || "") === "supervisor" ? "supervisor" : "worker"),
        role: act.role || null,
        label: act.label || act.role || null,
        nodeId: act.nodeId || null,
      };
    }
    return supervisorActor(m);
  }

  function writeMemory(m, act, actor) {
    const text = String(act?.text || act?.note || "").trim().slice(0, 2000);
    const scopeId = String(act?.scopeId || "").trim();
    const who = actor?.label || actor?.role || "agent";
    if (!scopeId || !text) {
      recordDecision(m, {
        action: "write_memory_denied",
        summary: "Denied write_memory from " + who + " — missing " + (!scopeId ? "scopeId" : "text"),
        reason: "Blocked: write_memory requires scopeId and text",
      });
      return { denied: true };
    }
    const access = accessOn(m, actor, scopeId);
    if (access !== "RW") {
      const why = access === "R" ? "READ-ONLY" : "not connected";
      recordDecision(m, {
        action: "write_memory_denied",
        summary: "Denied write_memory to " + scopeId + " (" + why + ")",
        reason: "Blocked: " + who + " has " + (access === "R" ? "R-only" : "no") + " access on " + scopeId,
      });
      return { denied: true };
    }
    if (isMissionScopeId(scopeId, m)) {
      if (act.category === "lessons") {
        const problem = memoryProblem(text, { key: act.key || "" });
        if (problem) {
          recordDecision(m, { action: "write_memory_denied", summary: "Memory lesson not saved — " + problem, reason: "Write a self-contained durable lesson for future missions, or save nothing." });
          return { denied: true };
        }
        mergeLessons(m, [{ key: act.key, type: act.entryType || act.noteType, text, why: act.why, correction: act.correction === true }], "write_memory");
      } else {
        const section = BLACKBOARD_KEYS.includes(act.key) ? act.key : BLACKBOARD_KEYS.includes(act.category) ? act.category : "findings";
        mergeBlackboard(m, { [section]: [text] }, "write_memory");
      }
    } else if (!memoryScopes) {
      recordDecision(m, {
        action: "write_memory_denied",
        summary: "Denied write_memory to " + scopeId + " — memory store unavailable",
        reason: "Blocked: scope was not modified",
      });
      return { denied: true };
    } else {
      try {
        let problem = memoryProblem(text, { key: act.key || "" });
        if (!problem && isReadOnlyReviewMission(m) && act.durable !== true) problem = "read-only review: reusable lessons need durable: true";
        const key = memoryKey(text, act.key);
        const explicitKey = hasExplicitMemoryKey(act.key, text);
        const correction = explicitKey && act.correction === true;
        let existingEntry = null;
        if (!problem) {
          const scope = memoryScopes.get(scopeId);
          const dup = findDuplicateMemory({ scope, text, key, correction });
          if (dup) problem = "duplicate of " + dup.kind + " memory";
          if (explicitKey) {
            existingEntry = (scope.items || []).find((it) =>
              ["active", "stale"].includes(it.status || "active") && it.type !== "check"
              && String(it.key || "").toLowerCase() === key.toLowerCase()) || null;
          }
          if (!problem && existingEntry && !correction) {
            problem = "key " + key + " already exists; set correction: true to propose a change for owner approval, or use a different key";
          }
        }
        if (problem) throw new Error(problem);
        if (existingEntry) {
          if (!memoryRetro?.proposeChange) throw new Error("changing existing memory requires the owner approval queue");
          memoryRetro.proposeChange(m, {
            scopeId, key, text, entryType: act.entryType || act.noteType || null, why: act.why || "",
          });
          recordDecision(m, {
            action: "write_memory",
            summary: "Proposed change to " + scopeId + " (" + key + "); awaiting owner approval",
            reason: text.slice(0, 180),
          });
          return { denied: false, pending: true };
        }
        memoryScopes.appendItem(scopeId, { key, explicitKey, type: act.entryType || act.noteType || null, text, author: { kind: "agent", name: who }, source: { missionId: m.id, prUrl: missionPrUrl(m) }, projectId: (m.projectIds && m.projectIds[0]) || null });
      } catch (e) {
        recordDecision(m, {
          action: "write_memory_denied",
          summary: "Denied write_memory to " + scopeId + " — " + String(e.message || e).slice(0, 140),
          reason: "Blocked: scope was not modified",
        });
        return { denied: true };
      }
    }
    recordDecision(m, {
      action: "write_memory",
      summary: "Wrote memory to " + scopeId + (act.key ? " (" + String(act.key).slice(0, 40) + ")" : ""),
      reason: text.slice(0, 180),
    });
    return { denied: false };
  }

  function deliverMailboxForWorker(m, w) {
    const box = Array.isArray(m.mailbox) ? m.mailbox : [];
    const roleN = normStr(w.role);
    const titleN = normStr(w.title);
    const unread = [];
    for (const msg of box) {
      if (msg.delivered) continue;
      const toN = normStr(msg.to);
      const toRoleN = normStr(msg.toRole);
      if (msg.to === w.id || (roleN && (toN === roleN || toRoleN === roleN)) || (titleN && toN === titleN)) {
        msg.delivered = true;
        msg.deliveredAt = nowIso();
        unread.push(msg);
      }
    }
    if (!unread.length) return "";
    return [
      "PEER MAILBOX (unread messages for you):",
      ...unread.map((msg) => "- [from " + msg.from + " · C" + (msg.cycle || 1) + "] " + msg.message),
    ].join("\n");
  }

  // Project toggle (default on). Several projects: off if any linked project turned it off.
  function selfCheckOn(m) {
    if (!projectsRef) return true;
    let ids = Array.isArray(m.projectIds) ? m.projectIds.map(String) : [];
    try {
      const inferred = projectsRef.inferProjectIdsForMission(m) || [];
      if (inferred.length) ids = inferred.map(String);
    } catch {}
    for (const id of ids) {
      let p = null;
      try { p = projectsRef.get(id); } catch {}
      if (p && p.selfCheck === false) return false;
    }
    return true;
  }

  // Project memory scopes linked to the mission (mission scope + linked projects).
  function missionProjectScopeIds(m) {
    const ids = new Set();
    if (m.projectScopeId) ids.add(String(m.projectScopeId));
    let pids = Array.isArray(m.projectIds) ? m.projectIds.map(String) : [];
    try {
      const inferred = projectsRef?.inferProjectIdsForMission?.(m) || [];
      if (inferred.length) pids = [...new Set([...pids, ...inferred.map(String)])];
    } catch {}
    for (const pid of pids) {
      try {
        const p = projectsRef?.get(pid);
        if (p?.memoryScopeId) ids.add(String(p.memoryScopeId));
      } catch {}
    }
    // Project scopes that point at a linked project by projectId.
    try {
      for (const sc of memoryScopes?.list?.() || []) {
        if (sc.scopeType === "project" && sc.projectId && pids.includes(String(sc.projectId))) ids.add(sc.id);
      }
    } catch {}
    return [...ids];
  }

  function missionHints(m, extra = "") {
    return extractFileHints((m.title || "") + " " + (m.goal || "") + " " + extra);
  }

  function changedFilesOf(workers) {
    const out = [];
    for (const w of workers || []) for (const f of w.diffSummary?.changedFiles || []) if (f && !out.includes(f)) out.push(f);
    return out;
  }

  // Checks for a coding worker. Before the work only hints are known; once its diff is known the
  // changed files decide which domain checks apply.
  function checksForCoder(m, w, { afterWork = false } = {}) {
    if (!memoryScopes) return null;
    const files = afterWork && Array.isArray(w.diffSummary?.changedFiles) && w.diffSummary.changedFiles.length ? w.diffSummary.changedFiles : null;
    const res = resolveChecks({
      scopes: memoryScopes.list(),
      projectScopeIds: missionProjectScopeIds(m),
      files,
      hints: missionHints(m, (w.title || "") + " " + (w.prompt || "")),
    });
    return isDefaultResolution(res) ? null : res;
  }

  // Reviewer: same list as the reviewed coder(s). Changed files of those coders are known by now
  // when the adapter reports diffs; otherwise the same hints the coder saw are used.
  function checksForReviewer(m, reviewer) {
    if (!memoryScopes) return null;
    const workers = m.workers || [];
    const parent = reviewer?.parentWorkerId ? workers.find((x) => x.id === reviewer.parentWorkerId) : null;
    const coders = parent ? [parent] : workers.filter((x) => isCodeWorker(x));
    const files = changedFilesOf(coders);
    const extra = coders.map((c) => (c.title || "") + " " + (c.prompt || "")).join(" ") + " " + (reviewer?.prompt || "");
    const res = resolveChecks({
      scopes: memoryScopes.list(),
      projectScopeIds: missionProjectScopeIds(m),
      files: files.length ? files : null,
      hints: missionHints(m, extra),
    });
    return isDefaultResolution(res) ? null : res;
  }

  function expectedFor(res) {
    return res ? expectedChecks(res) : null;
  }

  // Coders this reviewer should see claims for: explicit parent first, else every finished coder.
  function reviewClaims(m, reviewer) {
    const workers = m.workers || [];
    const parent = reviewer?.parentWorkerId ? workers.find((x) => x.id === reviewer.parentWorkerId) : null;
    const list = parent ? [parent] : workers.filter((x) => isCodeWorker(x) && x.selfCheck);
    return list.filter((x) => x.selfCheck).map((x) => ({ id: x.id, title: x.title, selfCheck: x.selfCheck }));
  }

  function storeSelfCheck(w, output, nudged, expected = null) {
    const prev = w.selfCheck && nudged ? w.selfCheck : null;
    // After the follow-up keep earlier items that the second report did not replace.
    const use = mergeFollowUpSelfCheck(prev, output, expected);
    w.selfCheck = {
      status: use.status,
      items: use.items,
      reported: use.reported,
      passed: use.passed,
      failed: use.failed,
      missingIds: use.missingIds || [],
      nudged: Boolean(nudged || w.selfCheckNudges),
      at: nowIso(),
      ...(expected ? { expected } : {}),
    };
    return w.selfCheck;
  }

  // One follow-up to the same worker in its own worktree. Returns false if it could not be sent.
  async function sendSelfCheckNudge(m, w, previousRun, allRuns) {
    const adapter = getActiveAdapter();
    const msg = nudgeMessage(w.selfCheck, w._selfCheckRes || null);
    let woke;
    try {
      if (!w.agentId || typeof adapter.steerAgent !== "function"
          || (m.adapterMode !== "local" && m.adapterMode !== "paperclip")
          || (adapter.id && adapter.id !== m.adapterMode)) return false;
      // Paperclip posts an issue comment and does not return the new run id.
      if (m.adapterMode === "paperclip" && !w.issueId) return false;
      woke = await adapter.steerAgent(w.agentId, msg, { issueId: w.issueId });
    } catch (e) {
      recordDecision(m, {
        action: "self_check_nudge_failed",
        targetWorkerId: w.id,
        summary: "Self-check follow-up could not be sent to " + w.title + ": " + String(e.message || e).slice(0, 120),
        reason: "Proceeding to review",
      });
      return false;
    }
    const previousIds = new Set([w.runId, previousRun?.id].filter(Boolean));
    if (w.issueId) for (const r of allRuns || []) if (r.issueId === w.issueId) previousIds.add(r.id);
    w._selfCheckFollowUp = {
      iteration: w.iteration || 1,
      issueId: w.issueId || null,
      previousIds: [...previousIds],
      previousOutput: String(w.output || ""),
      awaitingRun: !(woke?.runId && !previousIds.has(woke.runId)),
      completed: false,
    };
    w.runId = w._selfCheckFollowUp.awaitingRun ? null : woke.runId;
    w.selfCheckNudges = (w.selfCheckNudges || 0) + 1;
    w._selfCheckNudgedIteration = w.iteration || 1;
    if (w.selfCheck) w.selfCheck.nudged = true;
    w.status = "running";
    w.finishedAt = null;
    w.lastActivityAt = nowIso();
    recordDecision(m, {
      action: "self_check_nudge",
      targetWorkerId: w.id,
      summary: "Self-check follow-up sent to " + w.title + " (" + (w.selfCheck?.status || "missing") + ")",
      reason: "Missing or failing SELF-CHECK block; one follow-up, then review",
    });
    return true;
  }

  function buildWorkerPrompt(m, w) {
    const injected = renderMemoryInjection(m, {
      kind: "worker",
      role: w.role,
      label: w.title,
      nodeId: w.topologyNodeId || null,
      agentId: w.agentId || null,
    }, { taskPrompt: w.prompt || "" });
    const bb = ensureBlackboard(m);
    const bbBlock = blackboardText(m);
    const hasBbInInjected = injected && injected.includes("BLACKBOARD");
    const lockedFiles = Array.isArray(bb.lockedFiles) ? bb.lockedFiles : [];
    const lockDirective = w.integrator && lockedFiles.length
      ? [
          "FILE LOCKS (listed for context only): you are the integrator and may edit any of these files to combine the sub-mission branches.",
          ...lockedFiles.map((f) => "  - " + f),
        ].join("\n")
      : lockedFiles.length
      ? [
          "FILE LOCKS (STRICT — DO NOT EDIT files locked by another active worker):",
          ...lockedFiles.map((f) => "  - " + f),
          "If you must touch a locked file, stop and report a blocker instead of editing it directly.",
        ].join("\n")
      : "";
    const mailBlock = deliverMailboxForWorker(m, w);
    const tierLine = "Model tier: " + (w.modelTier || "balanced") + (w.model ? " (" + w.model + ")" : "");
    const selfCheckBlock = !selfCheckOn(m) ? ""
      : isReviewWorker(w) ? reviewerSelfCheckBlock(reviewClaims(m, w), checksForReviewer(m, w))
      : selfCheckApplies(w, m) ? workerSelfCheckBlock(checksForCoder(m, w)) : "";
    const body = [
      ...(w.integrator ? [w.integratorPrompt || w.prompt || "", ""] : []),
      "Mission: " + m.title,
      "Goal: " + m.goal,
      ...(m.repoPath ? ["Repository: " + m.repoPath + (m.integrationGate?.baseRef ? " (baseRef: " + m.integrationGate.baseRef + ")" : "")] : []),
      "Worker role: " + w.role + " (iteration #" + w.iteration + ") · " + tierLine,
      "",
      w.integrator ? "Follow the INTEGRATOR instructions at the top of this prompt." : w.prompt,
      ...(mailBlock ? ["", mailBlock] : []),
      ...(lockDirective ? ["", lockDirective] : []),
      "",
      injected ? (hasBbInInjected ? injected : injected + "\n\n" + bbBlock) : bbBlock,
      "",
      ...(renderInputsBlock(m, { kind: "worker", role: w.role }) ? ["", renderInputsBlock(m, { kind: "worker", role: w.role })] : []),
      ...(m.adapterMode !== "demo" ? ["", renderArtifactApiBlock(m, { kind: "worker", role: w.role })] : []),
      ...(m.adapterMode === "local" && isCodeWorker(w) && !w.integrator ? [
        "",
        ...(isSubMission(m) ? ["Git workflow (local worktree): commit all your changes on your current branch before finishing, and push your branch to origin (`git push -u origin HEAD`). Do NOT open a pull request: this mission is a sub-mission, and its parent mission integrates all sub-mission branches into ONE draft PR. Finish with your branch name and a short summary of the changes."] : ["Git workflow (local worktree): commit all your changes on your current branch before finishing. When the task or goal asks for a PR, push your branch and open it as a draft pull request with `gh pr create --draft`, unless the task explicitly asks for a ready PR. A draft does not start the automatic Swarm review; a human marks it ready for review."]),
      ] : []),
      ...(w.integrator ? ["", "Reminder: follow the INTEGRATOR instructions at the top of this prompt."] : []),
      ...(isSubMission(m) && !w.integrator && !(m.adapterMode === "local" && isCodeWorker(w)) ? ["", CHILD_NO_PR_RULE] : []),
    ].join("\n");
    const footer = "---\nMission ID: " + m.id + " · Worker ID: " + w.id + ". Report concise results and any blockers when finished.";
    const cap = m.adapterMode === "paperclip" && selfCheckBlock ? 8000 : 18000;
    return finishWorkerPrompt(m, body, selfCheckBlock, footer, cap);
  }

  function workerMatchesOwner(w, owner) {
    if (!owner) return false;
    const o = normStr(owner);
    return o === normStr(w.id) || o === normStr(w.title) || o === normStr(w.role) || o === normStr(w.agentName)
      || (normStr(w.title) && (normStr(w.title).includes(o) || o.includes(normStr(w.title))));
  }

  function detectFileLockConflicts(m, worker, changedFiles = []) {
    const bb = ensureBlackboard(m);
    const files = Array.isArray(changedFiles) ? changedFiles.filter(Boolean) : [];
    if (!files.length || !Array.isArray(bb.lockedFiles) || !bb.lockedFiles.length) return [];
    if (worker?.integrator) return [];
    const locks = bb.lockedFiles.map(parseLockEntry).filter(Boolean);
    if (!locks.length) return [];
    const otherActive = (m.workers || []).some((x) => x.id !== worker.id && (ACTIVE_WORKER.has(x.status) || x.status === "stuck"));
    m.fileLockConflicts = Array.isArray(m.fileLockConflicts) ? m.fileLockConflicts : [];
    worker.lockConflicts = Array.isArray(worker.lockConflicts) ? worker.lockConflicts : [];
    const added = [];
    for (const f of files) {
      const nf = normFilePath(f);
      if (!nf) continue;
      for (const lock of locks) {
        const match = nf === lock.norm || nf.endsWith("/" + lock.norm) || lock.norm.endsWith("/" + nf);
        if (!match) continue;
        // Skip if explicitly owned by this worker
        if (lock.owner && workerMatchesOwner(worker, lock.owner)) continue;
        // If no explicit owner, only flag when another worker is active or another worker already locked/owns it
        if (!lock.owner && !otherActive && (m.workers || []).length <= 1) continue;
        const already = m.fileLockConflicts.some((c) => c.workerId === worker.id && normFilePath(c.file) === nf);
        if (already) continue;
        const conflict = {
          file: f,
          lockEntry: lock.raw,
          workerId: worker.id,
          workerTitle: worker.title,
          lockedBy: lock.owner || "another active worker",
          at: nowIso(),
        };
        m.fileLockConflicts.push(conflict);
        if (m.fileLockConflicts.length > 40) m.fileLockConflicts = m.fileLockConflicts.slice(-40);
        worker.lockConflicts.push(conflict);
        added.push(conflict);
        recordDecision(m, {
          action: "file_lock_conflict",
          targetWorkerId: worker.id,
          summary: "File lock conflict: " + worker.title + " touched " + f + " (locked by " + conflict.lockedBy + ")",
          reason: "Locked file edited by another worker",
        });
      }
    }
    if (added.length) m._needsDecision = true;
    return added;
  }

  function scanAllWorkerLockConflicts(m) {
    let total = 0;
    for (const w of m.workers || []) {
      const files = w.diffSummary?.changedFiles || [];
      if (files.length) total += detectFileLockConflicts(m, w, files).length;
    }
    return total;
  }

  function broadcast(m) {
    try { memory.sendAll?.({ type: "mission", mission: present(m) }); } catch {}
  }

  function ensureTimer() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((e) => console.warn("missions tick: " + (e.message || e)));
    }, TICK_MS);
    timer.unref?.();
  }

  function stopTimerIfIdle() {
    if (!timer) return;
    if (load().some((m) => m.status === "running")) return;
    clearInterval(timer);
    timer = null;
  }

  function recordDecision(m, { summary, action, targetWorkerId = null, reason = "", costUsd = 0 }) {
    m.decisions = m.decisions || [];
    m.decisions.push({
      cycle: m.cycle || 1,
      at: nowIso(),
      summary: (cleanSummary(summary) || String(action || "supervisor step")).slice(0, 300),
      action: String(action || "observe"),
      targetWorkerId: targetWorkerId || null,
      reason: String(reason || "").slice(0, 300),
      costUsd: Math.round(Number(costUsd || 0) * 10000) / 10000,
    });
    if (m.decisions.length > 100) m.decisions = m.decisions.slice(-100);
  }

  function missionRuns(m) {
    try {
      const adapter = getActiveAdapter();
      if (m.adapterMode === "local" && typeof adapter?.peekRuns === "function") return adapter.peekRuns() || [];
    } catch {}
    return memory.state?.runs || [];
  }

  function supervisorIssueSet(m) {
    const ids = new Set(Array.isArray(m.supervisorIssueIds) ? m.supervisorIssueIds : []);
    if (m.supervisorRun?.issueId) ids.add(m.supervisorRun.issueId);
    return ids;
  }

  function workerIssueSet(w) {
    const ids = new Set(Array.isArray(w.issueIds) ? w.issueIds : []);
    if (w.issueId) ids.add(w.issueId);
    return ids;
  }

  // Sum EVERY run of every mission issue (all supervisor cycle issues, all runs and retries per
  // worker issue) plus unattached runs of mission agents started inside the mission window
  // (duplicate wakeups). Includes finished/cancelled runs, so their final usage is never dropped.
  function syncUsage(m) {
    if (m.adapterMode === "demo") return;
    const runs = missionRuns(m);
    if (!runs.length) return;
    const seen = new Set();
    const supIssues = supervisorIssueSet(m);
    let supTokens = Number(m._supervisorApiTokens || 0);
    let supCached = Number(m._supervisorApiCachedTokens || 0);
    let supCost = Number(m._supervisorApiCostUsd || 0);
    const supRunIds = new Set([m.supervisorRun?.runId].filter(Boolean));
    for (const r of runs) {
      if ((r.issueId && supIssues.has(r.issueId)) || (!r.issueId && supRunIds.has(r.id))) {
        seen.add(r.id);
        supTokens += runActiveTokens(r);
        supCached += runCachedTokens(r);
        supCost += runCostUsd(r);
      }
    }
    const workerAgents = new Set();
    for (const w of m.workers || []) {
      const ids = workerIssueSet(w);
      if (w.agentId) workerAgents.add(w.agentId);
      let tok = 0;
      let cached = 0;
      let cost = 0;
      let matched = 0;
      for (const r of runs) {
        if (seen.has(r.id)) continue;
        if ((r.issueId && ids.has(r.issueId)) || (!ids.size && w.runId && r.id === w.runId) || (w.runId && r.id === w.runId)) {
          seen.add(r.id);
          tok += runActiveTokens(r);
          cached += runCachedTokens(r);
          cost += runCostUsd(r);
          matched += 1;
        }
      }
      if (matched) {
        w.tokens = tok;
        w.cachedTokens = cached;
        w.costUsd = Math.round(cost * 10000) / 10000;
        w.runCount = matched;
      }
    }
    const missionAgents = new Set([m.supervisorAgentId, ...(m.workerAgentIds || []), ...workerAgents].filter(Boolean));
    const start = new Date(m.startedAt || m.createdAt || 0).getTime() - 5000;
    const end = (m.finishedAt ? new Date(m.finishedAt).getTime() : Date.now()) + 60000;
    let unTokens = 0;
    let unCached = 0;
    let unCost = 0;
    let unCount = 0;
    for (const r of runs) {
      if (r.issueId || seen.has(r.id) || !missionAgents.has(r.agentId)) continue;
      const t = new Date(r.createdAt || r.startedAt || 0).getTime();
      if (!t || t < start || t > end) continue;
      seen.add(r.id);
      unTokens += runActiveTokens(r);
      unCached += runCachedTokens(r);
      unCost += runCostUsd(r);
      unCount += 1;
    }
    m._supervisorTokens = Math.round(supTokens);
    m._supervisorCachedTokens = Math.round(supCached);
    m._supervisorCostUsd = Math.round(supCost * 10000) / 10000;
    m._unattachedTokens = Math.round(unTokens);
    m._unattachedCachedTokens = Math.round(unCached);
    m._unattachedCostUsd = Math.round(unCost * 10000) / 10000;
    m._unattachedRuns = unCount;
  }

  function recomputeTotals(m) {
    let cost = Number(m._supervisorCostUsd || 0) + Number(m._unattachedCostUsd || 0);
    let tokens = Number(m._supervisorTokens || 0) + Number(m._unattachedTokens || 0);
    let cachedTokens = Number(m._supervisorCachedTokens || 0) + Number(m._unattachedCachedTokens || 0);
    for (const w of m.workers || []) {
      cost += Number(w.costUsd || 0);
      tokens += Number(w.tokens || 0);
      cachedTokens += Number(w.cachedTokens || 0);
    }
    m.costUsd = Math.round(cost * 10000) / 10000;
    m.tokens = Math.round(tokens);
    m.cachedTokens = Math.round(cachedTokens);
  }

  function recordCycleMetric(m, { cycle = m.cycle || 1, durationMs = null, actionCount = 0, summary = "" } = {}) {
    recomputeTotals(m);
    const workers = m.workers || [];
    let workersCostUsd = 0;
    let workersTokens = 0;
    let activeWorkers = 0;
    for (const w of workers) {
      workersCostUsd += Number(w.costUsd || 0);
      workersTokens += Number(w.tokens || 0);
      if (ACTIVE_WORKER.has(w.status)) activeWorkers++;
    }
    const supervisorCostUsd = Math.round(Number(m._supervisorCostUsd || 0) * 10000) / 10000;
    const supervisorTokens = Math.round(Number(m._supervisorTokens || 0));
    const unattachedTokens = Math.round(Number(m._unattachedTokens || 0));
    workersCostUsd = Math.round(workersCostUsd * 10000) / 10000;
    workersTokens = Math.round(workersTokens);
    const now = Date.now();
    const dur = durationMs != null ? Math.max(0, Math.round(durationMs)) : Math.max(0, now - (m._cycleStartedAt || now));
    m._cycleStartedAt = now;
    const entry = {
      cycle: Number(cycle) || 1,
      at: nowIso(),
      durationMs: dur,
      supervisorCostUsd,
      supervisorTokens,
      workersCostUsd,
      workersTokens,
      totalCostUsd: m.costUsd,
      totalTokens: m.tokens,
      unattachedTokens,
      supervisorMode: resolveSupervisorMode(m),
      cycleTokens: 0,
      deltaTokens: 0,
      activeWorkers,
      actionCount: Number(actionCount) || 0,
      summary: String(summary || "").slice(0, 220),
    };
    m.cycleMetrics = Array.isArray(m.cycleMetrics) ? m.cycleMetrics : [];
    const idx = m.cycleMetrics.findIndex((c) => c.cycle === entry.cycle);
    if (idx >= 0) m.cycleMetrics[idx] = entry;
    else m.cycleMetrics.push(entry);
    if (m.cycleMetrics.length > 60) m.cycleMetrics = m.cycleMetrics.slice(-60);
    recomputeCycleDeltas(m);
    return entry;
  }

  // Per-cycle spend = this cycle's cumulative total minus the previous cycle's cumulative total.
  function recomputeCycleDeltas(m) {
    const list = Array.isArray(m.cycleMetrics) ? m.cycleMetrics : [];
    let prevTok = 0;
    let prevCost = 0;
    for (const c of list) {
      const tok = Number(c.totalTokens || 0);
      const cost = Number(c.totalCostUsd || 0);
      c.cycleTokens = Math.max(0, Math.round(tok - prevTok));
      c.deltaTokens = c.cycleTokens;
      c.cycleCostUsd = Math.max(0, Math.round((cost - prevCost) * 10000) / 10000);
      prevTok = Math.max(prevTok, tok);
      prevCost = Math.max(prevCost, cost);
    }
  }

  // Keep the latest cycle entry live so tokens that land after the decision (workers still
  // running, cancelled runs reporting final usage) are attributed to the current cycle.
  function refreshLatestCycleMetric(m) {
    const list = Array.isArray(m.cycleMetrics) ? m.cycleMetrics : [];
    if (!list.length) return;
    const last = list[list.length - 1];
    if (Number(last.cycle) !== Number(m.cycle || 1) && ACTIVE_MISSION.has(m.status)) return;
    let workersTokens = 0;
    let workersCostUsd = 0;
    for (const w of m.workers || []) { workersTokens += Number(w.tokens || 0); workersCostUsd += Number(w.costUsd || 0); }
    last.workersTokens = Math.round(workersTokens);
    last.workersCostUsd = Math.round(workersCostUsd * 10000) / 10000;
    last.supervisorTokens = Math.round(Number(m._supervisorTokens || 0));
    last.supervisorCostUsd = Math.round(Number(m._supervisorCostUsd || 0) * 10000) / 10000;
    last.unattachedTokens = Math.round(Number(m._unattachedTokens || 0));
    last.totalTokens = Math.max(Number(last.totalTokens || 0), Math.round(Number(m.tokens || 0)));
    last.totalCostUsd = Math.max(Number(last.totalCostUsd || 0), Number(m.costUsd || 0));
    recomputeCycleDeltas(m);
  }

  function repoPathFromWorkers(m) {
    for (const w of m.workers || []) {
      const idx = String(w.worktreePath || "").indexOf("/.swarm-worktrees/");
      if (idx > 0) return w.worktreePath.slice(0, idx);
    }
    return null;
  }

  function collectGateContext(m, opts = {}) {
    if (m.rollupParent && !opts.branches && m.integration?.branch && ["running", "verifying", "retrying", "verified"].includes(m.integration.status)) {
      return { repoPath: opts.repoPath || m.repoPath || repoPathFromWorkers(m), branches: [m.integration.branch] };
    }
    const branches = new Set(Array.isArray(opts.branches) ? opts.branches.filter(Boolean) : []);
    if (m.rollupParent && !opts.branches) {
      for (const r of collectChildBranchRecords(m, rollupMissions())) if (r.branch) branches.add(r.branch);
    }
    let repoPath = opts.repoPath || m.repoPath || null;
    for (const w of m.workers || []) {
      if (w.branch) branches.add(w.branch);
      if (!repoPath && w.worktreePath) {
        const idx = String(w.worktreePath).indexOf("/.swarm-worktrees/");
        if (idx > 0) repoPath = w.worktreePath.slice(0, idx);
      }
    }
    if (m.adapterMode === "local") {
      try {
        const adapter = getActiveAdapter();
        const runs = typeof adapter?.peekRuns === "function" ? adapter.peekRuns() : [];
        for (const w of m.workers || []) {
          if (!w.runId) continue;
          const r = runs.find((x) => x.id === w.runId);
          if (r?.branch) { w.branch = r.branch; branches.add(r.branch); }
          if (r?.worktreePath) {
            w.worktreePath = r.worktreePath;
            if (!repoPath) {
              const idx = String(r.worktreePath).indexOf("/.swarm-worktrees/");
              if (idx > 0) repoPath = r.worktreePath.slice(0, idx);
            }
          }
        }
      } catch {}
    }
    return { repoPath, branches: [...branches] };
  }

  async function executeGateCheck(m, opts = {}) {
    const ctx = collectGateContext(m, opts);
    const gate = await runIntegrationGate({
      repoPath: ctx.repoPath,
      baseRef: opts.baseRef || m.integrationGate?.baseRef || "HEAD",
      branches: ctx.branches,
      buildCmd: opts.buildCmd !== undefined ? opts.buildCmd : (m.buildCmd || null),
      adapterMode: m.adapterMode,
      simulate: opts.simulate || null,
    });
    m.integrationGate = gate;
    return gate;
  }

  function resolveMailboxActor(m, ref) {
    const raw = String(ref || "").trim();
    if (!raw) return { kind: "worker", role: "", label: "" };
    const w = (m.workers || []).find((x) => x.id === raw || normStr(x.title) === normStr(raw));
    if (w) return { kind: "worker", role: w.role, label: w.title, nodeId: w.topologyNodeId || null, agentId: w.agentId || null };
    if (raw === "supervisor") return supervisorActor(m);
    return { kind: "worker", role: raw, label: raw };
  }

  function sendPeerMessage(m, spec = {}, via = "supervisor") {
    const from = String(spec.from || via || "supervisor").trim().slice(0, 80);
    const to = String(spec.to || spec.toRole || "").trim().slice(0, 80);
    const message = String(spec.message || spec.text || "").trim().slice(0, 2000);
    if (!to || !message) {
      return { ok: false, denied: true, reason: "to and message are required" };
    }
    const topo = lookupTopology(m.topologyId);
    if (topo) {
      const fromActor = resolveMailboxActor(m, from);
      const toActor = resolveMailboxActor(m, to);
      if (!hasPeerEdge(topo, fromActor, toActor)) {
        const reason = "No peer edge in topology '" + topo.name + "' between " + from + " and " + to;
        recordDecision(m, {
          action: "peer_message_denied",
          summary: "Denied peer message " + from + " → " + to,
          reason,
        });
        return { ok: false, denied: true, reason };
      }
    }
    const targetWorker = (m.workers || []).find((x) => x.id === to);
    const entry = {
      id: uid("msg"),
      at: nowIso(),
      cycle: m.cycle || 1,
      from,
      to,
      toRole: spec.toRole ? String(spec.toRole).trim().slice(0, 40) : (targetWorker?.role || to),
      message,
      delivered: false,
    };
    m.mailbox = Array.isArray(m.mailbox) ? m.mailbox : [];
    m.mailbox.push(entry);
    if (m.mailbox.length > 100) m.mailbox = m.mailbox.slice(-100);
    recordDecision(m, {
      action: "send_peer_message",
      targetWorkerId: targetWorker?.id || null,
      summary: "Peer message: " + from + " → " + to,
      reason: message.slice(0, 180),
    });
    return { ok: true, denied: false, entry };
  }

  const integrationVerifying = new Set();
  function settleIntegrators(m) {
    if (!m.integration?.workerId) return;
    if (m.integration.status === "verifying" && !integrationVerifying.has(m.id) && m.status === "running") {
      const vw = integratorOf(m);
      if (vw && !isActiveWorker(vw)) {
        integrationVerifying.add(m.id);
        verifyIntegration(m, vw).catch((e) => {
          m.integration = { ...(m.integration || {}), status: "failed", lastError: "Verification error: " + String(e.message || e).slice(0, 300), updatedAt: nowIso() };
          m._needsDecision = true;
          save();
          broadcast(m);
        }).finally(() => { integrationVerifying.delete(m.id); });
      }
      return;
    }
    if (!["running", "retrying"].includes(m.integration.status)) return;
    const w = integratorOf(m);
    if (!w || isActiveWorker(w)) return;
    if (w._integratorSettledIteration === (w.iteration || 1)) return;
    w._integratorSettledIteration = w.iteration || 1;
    onIntegratorSettled(m, w);
  }

  // ---------- Sub-mission rollup: children deliver branches, an integrator worker opens ONE draft PR ----------
  function rollupMissions() {
    return load().concat(loadArchive());
  }

  // Branches of the parent's own code workers (not the integrator), merged together with child branches.
  function parentOwnBranchRecords(m) {
    const out = [];
    for (const w of m.workers || []) {
      if (w.integrator || w.role === "reviewer" || w.role === "researcher" || !w.branch) continue;
      if (m.integration?.branch && w.branch === m.integration.branch) continue;
      if (out.some((r) => r.branch === w.branch)) continue;
      const ds = w.diffSummary && typeof w.diffSummary === "object" ? w.diffSummary : null;
      out.push({
        missionId: m.id, title: "parent worker: " + w.title, domain: "parent", status: w.status, summary: "",
        branch: w.branch, workerId: w.id, role: w.role,
        changedFiles: Array.isArray(ds?.changedFiles) ? ds.changedFiles.slice(0, 50) : [],
        insertions: Number(ds?.insertions || 0), deletions: Number(ds?.deletions || 0),
      });
    }
    return out;
  }

  function integrationRecords(m) {
    return [...collectChildBranchRecords(m, rollupMissions()), ...parentOwnBranchRecords(m)];
  }

  function rollupChildren(m) {
    if (!m.rollupParent) return [];
    return subMissionDescendants(m, rollupMissions());
  }

  function integratorOf(m) {
    const id = m.integration?.workerId;
    return id ? (m.workers || []).find((w) => w.id === id) || null : null;
  }

  function pickIntegratorAgent(m) {
    const agents = memory.state?.agents || [];
    // Supervisor-designated agent (usually the topology hub, e.g. Architect), else the topology head, else Backend.
    if (m.supervisorAgentId && agents.some((a) => a.id === m.supervisorAgentId)) return m.supervisorAgentId;
    const topo = lookupTopology(m.topologyId);
    const head = topo ? resolveHeadNode(topo) : null;
    if (head?.agentId && agents.some((a) => a.id === head.agentId)) return head.agentId;
    const backend = agents.find((a) => a.id === "agt_3c221addb2a6") || agents.find((a) => /backend/i.test(String(a.name || "") + " " + String(a.role || "")));
    return backend?.id || null;
  }

  function integratorRole() {
    for (const r of ["coder", "backend", "worker"]) if (resolveRoleDef(r)) return r;
    return "coder";
  }

  function parentBaseRef(m) {
    return m.baseRef || (m.integrationGate?.baseRef && m.integrationGate.baseRef !== "HEAD" ? m.integrationGate.baseRef : null) || "origin/main";
  }

  function spawnIntegrator(m, { feedback = null } = {}) {
    const records = integrationRecords(m);
    const branch = m.integration?.branch || integrationBranchFor(m.id);
    const prompt = integratorPrompt({ parent: m, records, baseRef: parentBaseRef(m), branch, feedback, openPr: !isSubMission(m) });
    const w = spawnWorker(m, {
      title: "Integrator: merge sub-mission branches",
      role: integratorRole(),
      agentId: pickIntegratorAgent(m),
      prompt: prompt.slice(0, 4000),
      integrator: true,
      integratorPrompt: prompt,
      allowDuplicate: true,
      reason: feedback ? "Integration verification failed; retrying" : "All sub-missions finished; integrating their branches",
    });
    if (!w) return null;
    m.integration = {
      ...(m.integration || {}),
      status: "running",
      branch,
      workerId: w.id,
      attempts: Number(m.integration?.attempts || 0) + 1,
      lastError: feedback || null,
      branches: records.filter((r) => r.branch).map((r) => r.branch),
      updatedAt: nowIso(),
    };
    recordDecision(m, {
      action: "spawn_integrator",
      targetWorkerId: w.id,
      summary: "Spawned integrator " + (w.agentName || w.role) + " for " + m.integration.branches.length + " sub-mission branch(es) -> " + branch,
      reason: feedback ? oneLine(feedback, 200) : "All sub-missions finished",
    });
    save();
    broadcast(m);
    return w;
  }

  // Called on parent ticks and when a child finishes.
  function maybeStartIntegration(m) {
    if (!m.rollupParent || m.status !== "running" || m.reviewOnly === true) return false;
    if (m.integration && m.integration.status === "children_failed") {
      const now = childrenState(m, rollupMissions());
      if (now.allDone) {
        m.integration = { ...m.integration, status: "waiting_children", updatedAt: nowIso() };
        m._allowPartialRollup = false;
        recordDecision(m, { action: "sub_missions_recovered", summary: "Previously failed sub-mission(s) finished successfully; integration can start" });
      }
    }
    if (m.integration && m.integration.status !== "waiting_children") return false;
    const kids = rollupChildren(m);
    if (!kids.length) return false;
    const st = childrenState(m, rollupMissions());
    if (!st.allFinished) {
      if (!m.integration) m.integration = { status: "waiting_children", branch: integrationBranchFor(m.id), attempts: 0, updatedAt: nowIso() };
      return false;
    }
    if (st.failed.length) {
      if (m.integration?.status !== "children_failed") {
        m.integration = { ...(m.integration || {}), status: "children_failed", branch: integrationBranchFor(m.id), attempts: 0, updatedAt: nowIso() };
        recordDecision(m, {
          action: "sub_missions_failed",
          summary: "Sub-mission(s) ended without success: " + st.failed.map((f) => f.id + " (" + f.status + ")").join(", "),
          reason: "Integration waits for the supervisor or owner to decide",
        });
        m._needsDecision = true;
        save();
        broadcast(m);
      }
      return false;
    }
    if ((m.workers || []).some((w) => isActiveWorker(w) && !w.integrator)) return false;
    return Boolean(spawnIntegrator(m));
  }

  async function verifyIntegration(m, w) {
    const integ = m.integration || {};
    const records = integrationRecords(m);
    const childBranches = records.map((r) => r.branch).filter(Boolean);
    const repoPath = collectGateContext(m).repoPath || m.repoPath || null;
    const baseRef = parentBaseRef(m);
    let problems = [];
    let branch = integ.branch;
    let gateRef = null;
    if (m.adapterMode === "demo") {
      branch = integ.branch;
    } else {
      const v = await verifyIntegrationBranch({ repoPath, baseRef, branch: integ.branch, integratorBranch: w.branch || null, childBranches });
      problems = v.problems;
      if (v.name) branch = v.name;
      gateRef = v.ref || v.branch || null;
      if (v.ok && m.requireIntegrationGate !== false) {
        const gate = await runIntegrationGate({
          repoPath,
          baseRef,
          branches: [gateRef || branch],
          buildCmd: m.buildCmd || null,
          adapterMode: m.adapterMode,
        });
        m.integrationGate = gate;
        if ((gate.conflicts && gate.conflicts.length) || gate.status === "failed") {
          problems.push("Integration gate " + gate.status + ": " + gate.summary
            + ((gate.conflicts || []).length ? " | " + gate.conflicts.map((c) => c.branch + ": " + (c.files || []).join(", ")).join(" | ") : ""));
        } else if (gate.status === "skipped") {
          problems.push("Integration gate could not verify: " + gate.summary);
        }
      }
    }
    if (m.integration?.workerId !== w.id || m.integration?.status !== "verifying") return;
    const wantsPr = !isSubMission(m);
    const prUrl = wantsPr ? (w.prUrl || null) : null;
    if (wantsPr && !prUrl && m.adapterMode !== "demo") problems.push("No draft PR from the integration branch was found in the integrator output. Push " + integ.branch + " and open ONE draft PR with `gh pr create --draft`.");
    if (m.status !== "running") return;
    if (!problems.length) {
      m.integration = { ...integ, status: "verified", branch, prUrl: prUrl || integ.prUrl || null, lastError: null, verifiedAt: nowIso(), updatedAt: nowIso() };
      if (prUrl) m.prUrl = prUrl;
      recordDecision(m, {
        action: "integration_verified",
        targetWorkerId: w.id,
        summary: "Integration verified on " + branch + (prUrl ? "; PR " + prUrl : ""),
        reason: "All sub-mission branches merged" + (m.requireIntegrationGate !== false ? "; gate passed" : ""),
      });
      m._needsDecision = true;
      save();
      broadcast(m);
      if (isSubMission(m) && policyOf(m) !== "co_pilot") {
        finishMission(m, "done", { summary: ("Integrated sub-mission branches on " + branch + ". " + String(m.summary || "")).slice(0, 500) });
      }
      return;
    }
    const error = problems.join("\n");
    const attempts = Number(integ.attempts || 1);
    recordDecision(m, {
      action: "integration_failed",
      targetWorkerId: w.id,
      summary: "Integration verification failed (attempt " + attempts + "/" + MAX_INTEGRATOR_ATTEMPTS + "): " + oneLine(problems[0], 200),
      reason: oneLine(error, 400),
    });
    mergeBlackboard(m, { findings: ["Integration verification failed: " + oneLine(error, 400)] }, "server");
    if (attempts < MAX_INTEGRATOR_ATTEMPTS) {
      m.integration = { ...integ, status: "retrying", branch, lastError: error, updatedAt: nowIso() };
      const feedback = error + "\n\nIntegrator output tail:\n" + String(w.output || "").slice(-1200);
      // Re-run the same integrator in its worktree so its integration branch is kept.
      w.iteration = (w.iteration || 1) + 1;
      w.status = "running";
      w.error = null;
      w.finishedAt = null;
      w.prUrl = null;
      // Drop the finished run so the observer follows the new run, not the previous result.
      if (w.runId) w.runId = null;
      // Also drop the finished issue: findRun falls back to issueId and would re-attach the old run.
      if (w.issueId) { w.issueIds = pushUnique(w.issueIds, w.issueId); w.issueId = null; }
      w.output = "";
      w.lastActivityAt = nowIso();
      w.integratorPrompt = integratorPrompt({ parent: m, records, baseRef, branch: integ.branch, feedback, openPr: wantsPr }).slice(0, 12000);
      w.prompt = w.integratorPrompt.slice(0, 4000);
      m.integration.attempts = attempts + 1;
      m.integration.status = "running";
      if (m.adapterMode === "demo") {
        w._simStartedAt = Date.now();
      } else {
        dispatchLiveWorker(m, w).catch((e) => {
          w.status = "failed";
          w.error = String(e.message || e).slice(0, 300);
          w.finishedAt = nowIso();
          m._needsDecision = true;
        });
      }
      recordDecision(m, { action: "retry_integrator", targetWorkerId: w.id, summary: "Sent the verification error back to the integrator (attempt " + (attempts + 1) + ")" });
      save();
      broadcast(m);
      return;
    }
    m.integration = { ...integ, status: "failed", branch, lastError: error, updatedAt: nowIso() };
    save();
    broadcast(m);
    escalateToHuman(m, ("Integration failed after " + attempts + " integrator attempts: " + oneLine(error, 600) + ". Nudge with guidance to retry, or stop.").slice(0, 1500), "Sub-mission integration failed verification");
  }

  // Integrator finished (or failed): verify, or send the error back.
  function onIntegratorSettled(m, w) {
    if (!w?.integrator || !m.integration || m.integration.workerId !== w.id) return;
    if (m.integration.status === "verified") return;
    if (DONE_WORKER.has(w.status)) {
      m.integration = { ...m.integration, status: "verifying", updatedAt: nowIso() };
      integrationVerifying.add(m.id);
      verifyIntegration(m, w).catch((e) => {
        recordDecision(m, { action: "integration_failed", summary: "Integration verification error: " + String(e.message || e).slice(0, 200) });
        m.integration = { ...(m.integration || {}), status: "failed", lastError: "Verification error: " + String(e.message || e).slice(0, 300), updatedAt: nowIso() };
        m._needsDecision = true;
        save();
        broadcast(m);
        if (m.status === "running") escalateToHuman(m, "Integration verification errored: " + String(e.message || e).slice(0, 300) + ". Nudge to retry the integrator.", "Sub-mission integration verification error");
      }).finally(() => { integrationVerifying.delete(m.id); });
    } else if (FAIL_WORKER.has(w.status) || w.status === "cancelled" || w.status === "failed") {
      const attempts = Number(m.integration.attempts || 1);
      if (attempts < MAX_INTEGRATOR_ATTEMPTS && m.status === "running") {
        let respawned = null;
        try { respawned = spawnIntegrator(m, { feedback: "The previous integrator run " + w.status + ": " + String(w.error || "").slice(0, 300) + ". Continue the integration on " + m.integration.branch + " if it exists." }); } catch {}
        if (!respawned) {
          m.integration = { ...m.integration, status: "failed", lastError: "Integrator run " + w.status + " and a replacement integrator could not be spawned", updatedAt: nowIso() };
          escalateToHuman(m, "Integrator run " + w.status + " and a replacement could not be spawned (worker limit or role rejected). Nudge to retry the integrator.", "Integrator respawn failed");
        }
      } else if (m.status === "running") {
        m.integration = { ...m.integration, status: "failed", lastError: String(w.error || w.status), updatedAt: nowIso() };
        escalateToHuman(m, "Integrator failed " + attempts + " times: " + String(w.error || w.status).slice(0, 300), "Integrator worker failed");
      }
    }
  }

  // Block premature completion of parents with sub-missions and of sub-missions that opened nothing.
  function rollupCompletionBlock(m) {
    if (isSubMission(m) && m.rollupParent && m.integration && m.integration.status !== "verified") {
      return "Nested sub-missions are not integrated yet (integration status: " + m.integration.status + ").";
    }
    if (!m.rollupParent) return null;
    const st = childrenState(m, rollupMissions());
    if (st.total && !st.allFinished) return "Sub-missions still running: " + st.active.join(", ") + ". Wait for them; the server then spawns the integrator.";
    if (m.integration?.status === "verified") return null;
    if (st.failed.length && !m.integration?.workerId && m._allowPartialRollup) return null;
    if (st.failed.length && !m.integration?.workerId) return "Sub-mission(s) ended without success: " + st.failed.map((f) => f.id + " (" + f.status + ")").join(", ") + ". Respawn the sub-mission, or nudge to integrate the finished branches anyway.";
    return "The integrator has not produced a verified integration yet (status: " + (m.integration?.status || "not started") + "). The parent completes with the integrator's single draft PR.";
  }

  function spawnSubMission(m, act = {}) {
    const domain = String(act.domain || "sub").trim().slice(0, 60) || "sub";
    const title = String(act.title || (m.title + " · " + domain)).trim().slice(0, 100);
    let goal = String(act.goal || ("Complete " + domain + " workstream for: " + m.goal)).trim();
    if (!act.goal && goal.length > MISSION_GOAL_LIMIT) goal = goal.slice(0, MISSION_GOAL_LIMIT);
    const kidsBefore = rollupChildren(m).map((k) => k.mission || k);
    const childSpend = kidsBefore.reduce((sum, k) => sum + Number(k.costUsd || 0), 0);
    // Zero stays zero (no fallback to 15); otherwise subtract what existing sub-missions spent.
    let remaining = subMissionBudgetRemaining(m);
    if (remaining > 0) remaining = Math.max(0, Math.round((remaining - childSpend) * 100) / 100);
    const activeKids = kidsBefore.filter((k) => !TERMINAL_MISSION.has(k.status)).length;
    // Split what is left between the sub-missions still running and this new one.
    const share = Math.round((remaining / (activeKids + 1)) * 100) / 100;
    const actCap = finiteBudgetCap(act.budgetCapUsd);
    let child;
    try {
      child = create({
        title,
        goal,
        parentMissionId: m.id,
        subMission: true,
        domain,
        baseRef: m.baseRef || (m.integrationGate?.baseRef && m.integrationGate.baseRef !== "HEAD" ? m.integrationGate.baseRef : undefined),
        projectIds: Array.isArray(m.projectIds) ? m.projectIds : [],
        buildCmd: m.buildCmd || undefined,
        adapterMode: m.adapterMode,
        topologyId: act.topologyId || m.topologyId || null,
        projectScopeId: act.projectScopeId || m.projectScopeId || null,
        supervisorAgentId: act.supervisorAgentId || m.supervisorAgentId || null,
        workerAgentIds: Array.isArray(act.workerAgentIds) ? act.workerAgentIds : m.workerAgentIds,
        maxCycles: act.maxCycles || m.maxCycles || 8,
        maxWorkers: act.maxWorkers || Math.min(3, m.maxWorkers || 5),
        budgetCapUsd: actCap == null ? share : Math.min(remaining, actCap),
        maxTokens: m.maxTokens || null,
        supervisorMode: m.supervisorMode || "auto",
        autonomyPolicy: act.autonomyPolicy || policyOf(m),
        repoPath: act.repoPath || m.repoPath || null,
        targetNode: act.targetNode || m.targetNode || "auto",
        requireIntegrationGate: act.requireIntegrationGate !== undefined ? act.requireIntegrationGate : m.requireIntegrationGate,
      });
    } catch (e) {
      recordDecision(m, {
        action: "spawn_sub_mission_rejected",
        summary: "Sub-mission rejected: " + oneLine(e.message || e, 180),
        reason: e.code || "launch rejected",
      });
      m._needsDecision = true;
      return null;
    }
    m.rollupParent = true;
    if (actCap == null) {
      // Earlier sub-missions may have been given a larger share before this one existed.
      const live = rollupChildren(m).map((k) => k.mission || k).filter((k) => !TERMINAL_MISSION.has(k.status));
      if (live.length > 1) {
        const even = Math.round((remaining / live.length) * 100) / 100;
        for (const k of live) {
          // A 0 cap is a real zero budget here, so lowering to 0 is safe.
          if (Number(k.budgetCapUsd || 0) > even) k.budgetCapUsd = even;
        }
      }
    }
    if (!m.integration) m.integration = { status: "waiting_children", branch: integrationBranchFor(m.id), attempts: 0, updatedAt: nowIso() };
    recordDecision(m, {
      action: "spawn_sub_mission",
      summary: "Spawned sub-mission [" + domain + "]: " + title + " (" + child.id + ")",
      reason: goal.slice(0, 180),
    });
    return child;
  }

  function rollupToParent(child) {
    if (!child.parentMissionId) return;
    const parent = load().find((x) => x.id === child.parentMissionId);
    if (!parent) return;
    const tag = "[Sub-mission " + (child.domain || child.title) + "] ";
    const bb = ensureBlackboard(child);

    const decisions = [];
    if (child.summary) decisions.push(tag + child.summary);
    if (isSubMission(child)) {
      const br = [...new Set((child.workers || []).map((w) => w.branch).filter(Boolean))];
      if (child.integration?.branch && !br.includes(child.integration.branch)) br.push(child.integration.branch);
      decisions.push(tag + "branches: " + (br.join(", ") || "(none recorded)") + " (no PR: rolled up into the parent)");
    }
    for (const d of (bb.decisions || []).slice(-5)) decisions.push(tag + bbItemText(d));
    const findings = (bb.findings || []).slice(-5).map((f) => tag + bbItemText(f));
    mergeBlackboard(parent, { decisions, findings, ...(Array.isArray(bb.lessons) ? { lessons: bb.lessons } : {}) }, "sub_mission");
    recordDecision(parent, {
      action: "sub_mission_rollup",
      summary: "Sub-mission [" + (child.domain || child.title) + "] completed and rolled up into Blackboard",
      reason: (child.summary || "Completed").slice(0, 200),
    });
    if (ACTIVE_MISSION.has(parent.status)) parent._needsDecision = true;
    save();
    broadcast(parent);
    if (parent.rollupParent && isSubMission(child)) {
      // Start integration as soon as the last sub-mission finishes.
      setTimeout(() => {
        try {
          const current = load().find((x) => x.id === parent.id);
          if (!current) return;
          if (current.status === "waiting_human" && current.escalation?.kind === "no_progress" && !current.escalation.resolvedAt) {
            const st = childrenState(current, rollupMissions());
            if (st.total && st.allFinished) {
              current.escalation.resolvedAt = nowIso();
              current.escalation.decision = "superseded";
              current._pendingCompleteSummary = null;
              current._repetition = null;
              current.status = "running";
            }
          }
          maybeStartIntegration(current);
          save();
          broadcast(current);
          ensureTimer();
        } catch (e) {
          const current = load().find((x) => x.id === parent.id);
          if (current) {
            recordDecision(current, { action: "error", summary: "Integrator spawn failed: " + String(e.message || e).slice(0, 200) });
            save();
            broadcast(current);
            ensureTimer();
          }
        }
      }, 0);
    }
  }

  async function cancelAdapterRun(mode, runId) {
    if (!runId || mode === "demo") return;
    try {
      const adapter = getActiveAdapter();
      if (adapter && typeof adapter.stopRun === "function") {
        await adapter.stopRun(runId);
        return;
      }
    } catch {}
    if (mode === "paperclip" && PAPERCLIP_API_KEY) {
      pc("POST", "/heartbeat-runs/" + runId + "/cancel", {}).catch(() => {});
    }
  }

  async function closeAdapterIssue(mode, issueId, status = "cancelled") {
    if (!issueId || mode === "demo") return;
    try {
      const adapter = getActiveAdapter();
      if (adapter && typeof adapter.closeIssue === "function") await adapter.closeIssue(issueId, status);
    } catch { /* issue may already be closed */ }
  }

  // Cancel every active/queued run of the mission: all runs on supervisor cycle issues and worker
  // issues (including follow-up/automation re-runs), plus unattached runs of mission agents
  // started during the mission window. Optionally close the issues so automation cannot re-wake them.
  async function cancelMissionRuns(m, { closeIssues = true, keepWorkers = false, missionStatus = null } = {}) {
    if (m.adapterMode === "demo") return { cancelledRuns: 0, closedIssues: 0 };
    try { await refresh?.(true); } catch {}
    const runs = missionRuns(m);
    const supIssues = supervisorIssueSet(m);
    const workerIssues = new Set();
    for (const w of m.workers || []) for (const id of workerIssueSet(w)) workerIssues.add(id);
    const missionAgents = new Set([m.supervisorAgentId, ...(m.workerAgentIds || []), ...(m.workers || []).map((w) => w.agentId)].filter(Boolean));
    const start = new Date(m.startedAt || m.createdAt || 0).getTime() - 5000;
    const targets = new Set();
    for (const r of runs) {
      if (!RUN_ACTIVE.has(r.status)) continue;
      if (r.issueId && (supIssues.has(r.issueId) || workerIssues.has(r.issueId))) targets.add(r.id);
      else if (!r.issueId && missionAgents.has(r.agentId)) {
        const t = new Date(r.createdAt || r.startedAt || 0).getTime();
        if (t && t >= start) targets.add(r.id);
      }
    }
    if (m.supervisorRun?.runId && ACTIVE_WORKER.has(m.supervisorRun.status)) targets.add(m.supervisorRun.runId);
    if (!keepWorkers) {
      for (const w of m.workers || []) if (w.runId && (ACTIVE_WORKER.has(w.status) || w.status === "cancelled")) targets.add(w.runId);
    }
    await Promise.all([...targets].map((id) => cancelAdapterRun(m.adapterMode, id)));
    let closed = 0;
    if (closeIssues) {
      const succeededWorkerIssues = new Set();
      for (const w of m.workers || []) {
        if (w.status === "succeeded") {
          for (const id of workerIssueSet(w)) succeededWorkerIssues.add(id);
        }
      }
      const supCloseStatus = missionStatus === "done" ? "done" : "cancelled";
      const closeTasks = [];
      for (const id of supIssues) closeTasks.push(closeAdapterIssue(m.adapterMode, id, supCloseStatus));
      for (const id of workerIssues) {
        closeTasks.push(closeAdapterIssue(m.adapterMode, id, succeededWorkerIssues.has(id) ? "done" : "cancelled"));
      }
      await Promise.all(closeTasks);
      closed = closeTasks.length;
      // Changing an issue status can itself enqueue an automation run; sweep again shortly after.
      const sweep = async () => {
        try { await refresh?.(true); } catch {}
        const later = missionRuns(m).filter((r) => RUN_ACTIVE.has(r.status) && (
          (r.issueId && (supIssues.has(r.issueId) || workerIssues.has(r.issueId)))
          || (!r.issueId && missionAgents.has(r.agentId) && new Date(r.createdAt || r.startedAt || 0).getTime() >= start)
        ));
        await Promise.all(later.map((r) => cancelAdapterRun(m.adapterMode, r.id)));
      };
      setTimeout(() => { sweep().catch(() => {}); }, 4000).unref?.();
      setTimeout(() => { sweep().catch(() => {}); }, 15000).unref?.();
    }
    return { cancelledRuns: targets.size, closedIssues: closed };
  }

  // Close supervisor cycle issues from earlier cycles so Paperclip automation cannot re-wake them.
  async function closePriorSupervisorIssues(m, { keepIssueId = null } = {}) {
    if (m.adapterMode === "demo") return;
    const ids = [...supervisorIssueSet(m)].filter((id) => id !== keepIssueId && !(m._closedSupervisorIssues || []).includes(id));
    if (!ids.length) return;
    const runs = missionRuns(m);
    for (const id of ids) {
      for (const r of runs) {
        if (r.issueId === id && RUN_ACTIVE.has(r.status)) await cancelAdapterRun(m.adapterMode, r.id);
      }
      await closeAdapterIssue(m.adapterMode, id, "done");
      m._closedSupervisorIssues = pushUnique(m._closedSupervisorIssues, id);
    }
    // A status change can enqueue an automation run on the closed issue; cancel those shortly after.
    const closedIds = new Set(ids);
    const sweep = async () => {
      try { await refresh?.(true); } catch {}
      const later = missionRuns(m).filter((r) => r.issueId && closedIds.has(r.issueId) && RUN_ACTIVE.has(r.status));
      await Promise.all(later.map((r) => cancelAdapterRun(m.adapterMode, r.id)));
      if (later.length) { syncUsage(m); recomputeTotals(m); save(); }
    };
    setTimeout(() => { sweep().catch(() => {}); }, 4000).unref?.();
  }

  function finishMission(m, status, { error = null, summary = null } = {}) {
    if (m.finishedAt && !ACTIVE_MISSION.has(m.status)) return;
    m.status = status;
    m.finishedAt = nowIso();
    if (error) m.error = String(error).slice(0, 500);
    if (summary) m.summary = String(summary).slice(0, 600);
    const audit = status === "done" && isReportOnlyAudit(m) ? auditReportOf(m) : null;
    if (audit) m.result = audit.report;
    // Persist the final report once, so later truncation of lastSupervisorOutput cannot lose it.
    if (!m.result) {
      const derived = completeResultFromOutput(m.lastSupervisorOutput);
      if (derived) m.result = derived.slice(0, 40000);
      else if (m._pendingCompleteResult) m.result = String(m._pendingCompleteResult).slice(0, 40000);
    }
    m._pendingCompleteResult = null;
    if (status !== "waiting_human" && m.escalation && !m.escalation.resolvedAt) {
      m.escalation.resolvedAt = nowIso();
      m.escalation.decision = status;
    }
    for (const w of m.workers || []) {
      if (ACTIVE_WORKER.has(w.status) || w.status === "stuck") {
        // Any worker still running when the mission ends was interrupted, not completed.
        w.status = "cancelled";
        w.finishedAt = w.finishedAt || nowIso();
      }
    }
    if (m.supervisorRun && ACTIVE_WORKER.has(m.supervisorRun.status)) {
      m.supervisorRun.status = status === "done" ? "succeeded" : "cancelled";
    }
    m._supervisorApiAbort?.abort?.();
    syncUsage(m);
    recomputeTotals(m);
    refreshLatestCycleMetric(m);
    if (m.adapterMode !== "demo") {
      // Cancel active runs and close mission issues with accurate done vs cancelled status;
      // then re-read final usage once runs settle.
      cancelMissionRuns(m, { closeIssues: true, missionStatus: status })
        .catch(() => {})
        .then(() => new Promise((res) => setTimeout(res, 1500)))
        .then(() => refresh?.(true))
        .catch(() => {})
        .then(() => {
          syncUsage(m);
          recomputeTotals(m);
          refreshLatestCycleMetric(m);
          save();
          broadcast(m);
        });
    }
    save();
    broadcast(m);
    if (status !== "done" && isSubMission(m)) {
      try {
        const parent = load().find((x) => x.id === m.parentMissionId);
        if (parent && ACTIVE_MISSION.has(parent.status)) { parent._needsDecision = true; save(); }
      } catch {}
    }
    if (status === "done") {
      if (m.parentMissionId) {
        try { rollupToParent(m); } catch {}
      }
      try {
        if (memoryScopes?.recordMissionCompleted) {
          const scopeIds = new Set();
          const actors = [
            [supervisorActor(m), ""],
            ...(m.workers || []).map((w) => [{
              kind: "worker",
              role: w.role,
              label: w.title,
              nodeId: w.topologyNodeId || null,
              agentId: w.agentId || null,
            }, w.prompt || ""]),
          ];
          for (const [actor, taskPrompt] of actors) {
            const { resolvedScopes } = resolveScopesForActor(m, actor, (m.title || "") + " " + (m.goal || "") + " " + taskPrompt);
            for (const r of resolvedScopes) scopeIds.add(r.scope.id);
          }
          memoryScopes.recordMissionCompleted(m.id, {
            mission: { projectIds: Array.isArray(m.projectIds) ? m.projectIds : [], projectScopeId: m.projectScopeId || null },
            projects: projectsRef?.list?.() || [],
            scopeIds: [...scopeIds],
          });
        }
      } catch {}
      try { memoryRetro?.generateForMission?.(m); } catch {}
    }
    if (triggersRef && typeof triggersRef.onInternalEvent === "function") {
      const evType = status === "done"
        ? "mission.completed"
        : (status === "failed" || status === "budget_stopped" || status === "error" ? "mission.failed" : null);
      if (evType) {
        try { triggersRef.onInternalEvent(evType, { mission: present(m) }); } catch {}
      }
      // Stopped/cancelled missions emit no trigger event, but they still free the trigger's queue.
      if (!evType && FINISHED_MISSION.has(status) && typeof triggersRef.onMissionSettled === "function") {
        try { triggersRef.onMissionSettled(present(m)); } catch {}
      }
    }
    if (memory.telegram && typeof memory.telegram.onMissionFinish === "function") {
      Promise.resolve(memory.telegram.onMissionFinish(present(m))).catch(() => {});
    }
    setTimeout(() => refresh?.(true), 60);
    stopTimerIfIdle();
  }

  function checkBudget(m) {
    syncUsage(m);
    recomputeTotals(m);
    if (Number(m.maxTokens) > 0 && Number(m.tokens || 0) > Number(m.maxTokens)) {
      const cachedNote = m.cachedTokens > 0 ? ", +" + fmtTokensShort(m.cachedTokens) + " cached excluded" : "";
      const msg = "Token budget " + fmtTokensShort(m.maxTokens) + " exceeded (" + fmtTokensShort(m.tokens) + " uncached tok used" + cachedNote + ")";
      recordDecision(m, {
        action: "budget_stop",
        summary: msg,
        reason: "Hard mission token cap reached; cancelling active runs.",
        costUsd: m.costUsd,
      });
      finishMission(m, "budget_stopped", { error: msg });
      return true;
    }
    const cap = finiteBudgetCap(m.budgetCapUsd);
    if (cap == null || cap < 0) return false;
    const spentRaw = Number(m.costUsd);
    const spent = Number.isFinite(spentRaw) ? spentRaw : 0;
    if (spent <= cap) return false;
    const msg = "Budget cap $" + cap.toFixed(2) + " exceeded ($" + spent.toFixed(2) + ")";
    recordDecision(m, {
      action: "budget_stop",
      summary: msg,
      reason: "Hard mission budget cap reached; cancelling active workers.",
      costUsd: m.costUsd,
    });
    finishMission(m, "budget_stopped", { error: msg });
    return true;
  }

  // ---------- Worker dispatch across Paperclip / Local / Demo ----------
  // Returns an existing worker that makes this spawn redundant, or null.
  // Duplicate = same role + near-identical title, and that worker already succeeded (or is still
  // active). Only enforced when the mission already has a PR, or the twin succeeded recently,
  // so a genuinely new attempt after a failure is still allowed.
  function findDuplicateWorker(m, spec, role) {
    const title = String(spec.title || "").trim();
    if (!title) return null;
    const workers = m.workers || [];
    const prExists = Boolean(missionPrUrl(m));
    const cycle = m.cycle || 1;
    for (const w of [...workers].reverse()) {
      if ((w.role || "coder") !== role) continue;
      if (titleSimilarity(w.title, title) < TITLE_SIMILARITY_THRESHOLD) continue;
      if (isActiveWorker(w)) return { worker: w, why: "already running" };
      if (!DONE_WORKER.has(w.status)) continue;
      const recent = cycle - (w.cycleSpawned || 1) <= REPETITION_CYCLE_LIMIT + 1;
      if (prExists || recent) return { worker: w, why: prExists ? "already succeeded and the mission PR exists" : "already succeeded recently" };
    }
    return null;
  }

  function blockDuplicateSpawn(m, spec, role, dup, action) {
    const w = dup.worker;
    const note = "Server blocked duplicate " + action + " \"" + oneLine(spec.title, 80) + "\" (" + role + "): "
      + w.id + " \"" + oneLine(w.title, 80) + "\" " + dup.why + " (status " + w.status
      + (w.branch ? ", branch " + w.branch : "") + (w.prUrl ? ", PR " + w.prUrl : "") + ")."
      + (missionPrUrl(m) ? " Mission PR: " + missionPrUrl(m) + ". If the PR satisfies the goal, emit complete; otherwise steer/retry that worker with a specific fix." : " Use retry_worker on it if a revision is needed.");
    mergeBlackboard(m, { findings: [note] }, "server");
    recordDecision(m, {
      action: "skip_duplicate",
      targetWorkerId: w.id,
      summary: "Blocked duplicate " + action + ": " + oneLine(spec.title || role, 100),
      reason: note,
    });
    // Nothing new is running, so wake the supervisor again; the repetition detector escalates if this repeats.
    m._needsDecision = true;
    return null;
  }

  const rejectedNodeTurns = new WeakSet();
  const countedNodeTurns = new WeakSet();
  function spawnWorker(m, spec, action = null, strictNode = false) {
    const workers = m.workers || [];
    const topo = lookupTopology(m.topologyId);
    const requestedNodeId = spec.nodeId || spec.topologyNodeId || null;
    const explicitNode = requestedNodeId && topo
      ? (topo.nodes || []).find((n) => n.kind === "agent" && n.id === requestedNodeId) || null
      : null;

    // Resolve role against the unified roles registry; never silently turn an unknown role into coder.
    const rawRole = spec.role != null && String(spec.role).trim() !== ""
      ? String(spec.role).trim()
      : (explicitNode?.role || "");
    const roleDef = resolveRoleDef(rawRole);
    if (!roleDef) {
      const validIds = listValidRoles().map((r) => r.id).join(", ");
      const msg = "Server rejected " + (action || "spawn_worker") + ": unknown role "
        + JSON.stringify(rawRole || "") + ". Choose a role from: " + validIds + ".";
      mergeBlackboard(m, { findings: [msg] }, "server");
      recordDecision(m, {
        action: "invalid_role",
        summary: "Rejected unknown role: " + oneLine(rawRole || "(empty)", 60),
        reason: msg,
      });
      m._needsDecision = true;
      return null;
    }
    const role = roleDef.id;
    const baseType = roleDef.baseType || "code";

    if (!spec.allowDuplicate) {
      const dup = findDuplicateWorker(m, spec, role);
      if (dup) return blockDuplicateSpawn(m, spec, role, dup, action || (spec.parentWorkerId ? "request_review" : "spawn_worker"));
    }
    const activeWorkers = workers.filter((w) => w.status === "running" || w.status === "queued");
    if (activeWorkers.length >= m.maxWorkers) {
      recordDecision(m, {
        action: "skip_spawn",
        summary: "Active worker cap (" + m.maxWorkers + ") reached; skipped " + (spec.title || "worker"),
        reason: "maxWorkers limit",
      });
      return null;
    }
    const agents = memory.state?.agents || [];
    const poolIds = m.workerAgentIds?.length ? new Set(m.workerAgentIds) : null;
    const poolAgents = poolIds ? agents.filter((a) => poolIds.has(a.id)) : agents;
    const explicitAgentId = spec.agentId || explicitNode?.agentId || null;
    const spawnActor = {
      nodeId: explicitNode?.id || requestedNodeId || null,
      ...(explicitAgentId ? { agentId: explicitAgentId } : {}),
      kind: "worker",
      role,
      label: spec.title || "",
    };
    let choice = { node: null, ambiguous: [] };
    if (topo && !explicitNode) {
      choice = resolveSpawnNode(topo, spawnActor, { projectScopeId: m.projectScopeId, missionId: m.id }, m.domain || "");
      // A review follows the branch of the worker it reviews.
      const reviewed = choice.ambiguous.length && spec.parentWorkerId
        ? workers.find((x) => x.id === spec.parentWorkerId) : null;
      const inherited = reviewed?.topologyNodeId
        ? choice.ambiguous.find((n) => n.id === reviewed.topologyNodeId) : null;
      if (inherited) choice = { node: inherited, ambiguous: [] };
      if (choice.ambiguous.length && strictNode) {
        const options = choice.ambiguous.map((n) => {
          const parents = controlParents(topo, n.id);
          return n.id + (parents.length ? " (" + parents.map((p) => oneLine(p.label, 40)).join(", ") + ")" : "");
        }).join("; ");
        const msg = "Server rejected " + (action || "spawn_worker") + " " + JSON.stringify(oneLine(spec.title || role, 80))
          + ": ambiguous topology node with different memory access. No worker started. Retry with nodeId set to one of: " + options + ".";
        mergeBlackboard(m, { findings: [msg] }, "server");
        recordDecision(m, { action: "ambiguous_node", summary: "Rejected ambiguous topology node: " + oneLine(spec.title || role, 60), reason: msg });
        m._ambiguousNodeMessage = msg;
        rejectedNodeTurns.add(m);
        const cycles = Array.isArray(m._ambiguousNodeCycles) ? m._ambiguousNodeCycles : [];
        if (!countedNodeTurns.has(m)) cycles.push(m.cycle || 0);
        countedNodeTurns.add(m);
        m._ambiguousNodeCycles = cycles;
        // Give the supervisor two later turns to correct itself, then stop and ask a human.
        if (cycles.length >= 3) {
          m._needsDecision = false;
          escalateToHuman(m, msg, "Supervisor repeatedly spawned workers without a valid topology node");
        } else {
          m._needsDecision = true;
        }
        return null;
      }
    }
    const modelCfg = resolveModelConfig(topo, choice.node ? { ...spawnActor, nodeId: choice.node.id } : spawnActor, { roles });
    const resolvedNode = modelCfg.nodeId && topo
      ? (topo.nodes || []).find((n) => n.kind === "agent" && n.id === modelCfg.nodeId) || null
      : null;
    const preferredAgentId = explicitAgentId || resolvedNode?.agentId || null;
    const agent = matchAgent(poolAgents.length ? poolAgents : agents, preferredAgentId, role);
    const launchRules = rulesForMission(m);
    if (launchRules) {
      const violation = projectLaunchViolation(launchRules, {
        targetNode: m.targetNode || "auto",
        clis: agent?.cli ? [agent.cli] : [],
      });
      if (violation) {
        mergeBlackboard(m, { findings: ["Server rejected " + (action || "spawn_worker") + ": " + violation.message] }, "server");
        recordDecision(m, {
          action: violation.code || "project_rules",
          summary: "Rejected " + (action || "spawn_worker") + ": " + oneLine(violation.message, 160),
          reason: violation.message,
        });
        m._needsDecision = true;
        return null;
      }
    }
    const modelTier = ["fast", "balanced", "reasoning"].includes(normStr(spec.modelTier))
      ? normStr(spec.modelTier)
      : (modelCfg.modelTier || roleDef.modelTier || "balanced");
    const model = spec.model ? String(spec.model).trim().slice(0, 80) : (modelCfg.model || null);

    const w = {
      id: uid("wrk"),
      title: String(spec.title || (roleDef.name + " worker")).slice(0, 80),
      role,
      baseType,
      agentId: agent?.id || preferredAgentId || null,
      agentName: agent?.name || roleDef.name || (baseType === "review" ? "Reviewer" : baseType === "test" ? "QA" : "Worker"),
      issueId: null,
      issueIdentifier: null,
      runId: null,
      status: "running",
      cycleSpawned: m.cycle || 1,
      iteration: Math.max(1, Math.round(Number(spec.iteration) || 1)),
      parentWorkerId: spec.parentWorkerId || null,
      prompt: String(spec.prompt || m.goal).slice(0, MISSION_GOAL_LIMIT),
      ...(spec.integrator ? { integrator: true, integratorPrompt: String(spec.integratorPrompt || spec.prompt || "").slice(0, 12000) } : {}),
      topologyNodeId: spec.nodeId || spec.topologyNodeId || modelCfg.nodeId || null,
      modelTier,
      model,
      branch: spec.branch ? String(spec.branch).trim() : null,
      worktreePath: spec.worktreePath ? String(spec.worktreePath).trim() : null,
      costUsd: 0,
      tokens: 0,
      cachedTokens: 0,
      output: "",
      error: null,
      startedAt: nowIso(),
      finishedAt: null,
      steeredCount: 0,
      nudgeCount: 0,
      respawnCount: 0,
      lastActivityAt: nowIso(),
      lastOutputLen: 0,
      stuckCount: 0,
      prUrl: null,
      diffSummary: null,
      lockConflicts: [],
    };

    if (strictNode && !rejectedNodeTurns.has(m)) {
      delete m._ambiguousNodeMessage;
      delete m._ambiguousNodeCycles;
    }
    if (m.adapterMode === "demo") {
      const scale = demoScale();
      const baseSec = baseType === "review" ? 3.5 : baseType === "test" ? 4.5 : 5.5;
      w._simDurationSec = Math.max(0.08, Math.round(baseSec * scale * 100) / 100);
      w._simStartedAt = Date.now();
      w._simTargetTokens = baseType === "code" ? 18000 : 11000;
      w._simTargetCost = Math.round((baseType === "code" ? 0.55 : 0.32) * 100) / 100;
      w._willStall = Boolean(spec._willStall);
    } else {
      dispatchLiveWorker(m, w).catch((e) => {
        w.status = "failed";
        w.error = String(e.message || e).slice(0, 300);
        w.finishedAt = nowIso();
        m._needsDecision = true;
        save();
        broadcast(m);
      });
    }

    workers.push(w);
    m.workers = workers;
    recordDecision(m, {
      action: spec.parentWorkerId ? "request_review" : "spawn_worker",
      targetWorkerId: w.id,
      summary: (spec.parentWorkerId ? "Requested review: " : "Spawned worker: ") + w.title + " (" + w.role + ")",
      reason: spec.reason || spec.prompt?.slice(0, 140) || "",
    });
    return w;
  }

  async function dispatchLiveWorker(m, w) {
    const adapter = getActiveAdapter();
    if (!w.agentId) throw new Error("no agent available for worker " + w.title);
    const title = ("[Mission · " + w.role.toUpperCase() + "] " + w.title).slice(0, 180);
    const description = buildWorkerPrompt(m, w);

    const created = await adapter.createTask({
      title,
      description,
      priority: "high",
      status: "todo",
      assigneeAgentId: w.agentId,
      wake: true,
      source: "mission",
      modelTier: w.modelTier || null,
      model: w.model || null,
      reuseWorktreePath: w.worktreePath || null,
      reuseBranch: w.branch || null,
      targetNode: m.targetNode || "auto",
      repoPath: m.repoPath || null,
      baseBranch: m.baseRef || null,
      projectId: (Array.isArray(m.projectIds) && m.projectIds[0]) || null,
      missionId: m.id,
    });
    if (w.issueId && w.issueId !== created?.id) {
      w.issueIds = pushUnique(w.issueIds, w.issueId);
      closeAdapterIssue(m.adapterMode, w.issueId, "done").catch(() => {});
    }
    w.issueId = created?.id || null;
    w.issueIds = pushUnique(w.issueIds, w.issueId);
    w.issueIdentifier = created?.identifier || null;
    w.runId = created?.runId || null;
    if (created?.branch) w.branch = created.branch;
    if (created?.worktreePath) w.worktreePath = created.worktreePath;
    w.dispatchedAt = nowIso();
    if (!ACTIVE_MISSION.has(m.status)) {
      if (w.runId) cancelAdapterRun(m.adapterMode, w.runId);
      w.status = "cancelled";
      w.finishedAt = nowIso();
    }
    save();
    broadcast(m);
    setTimeout(() => refresh?.(true), 120);
  }

  async function steerWorker(m, workerId, message, reason) {
    const w = (m.workers || []).find((x) => x.id === workerId);
    if (!w) return;
    w.steeredCount = (w.steeredCount || 0) + 1;
    w.lastSteerAt = nowIso();
    w.lastActivityAt = nowIso();
    if (w.status === "stuck") w.status = "running";
    if (m.adapterMode === "demo") {
      if (w.status === "stuck") {
        w.status = "running";
        w._willStall = false;
        w._simStartedAt = Date.now() - Math.round((w._simDurationSec || 2) * 500);
      }
      w.output = (w.output ? w.output + "\n" : "") + "[Supervisor steer] " + String(message || "").slice(0, 200);
    } else if (w.agentId) {
      try {
        const adapter = getActiveAdapter();
        await adapter.steerAgent(w.agentId, String(message || "Continue and report status"), { issueId: w.issueId });
      } catch (e) {
        w.error = "steer warning: " + String(e.message || e).slice(0, 120);
      }
    }
    recordDecision(m, {
      action: "steer_worker",
      targetWorkerId: w.id,
      summary: "Steered " + w.title + ": " + String(message || "").slice(0, 100),
      reason: reason || "Unblocking worker",
    });
  }

  function retryWorker(m, workerId, prompt, reason) {
    const prev = (m.workers || []).find((x) => x.id === workerId);
    if (!prev) return null;
    if (m.adapterMode === "demo") {
      prev.status = "running";
      prev.iteration = (prev.iteration || 1) + 1;
      prev.error = null;
      prev.finishedAt = null;
      prev._simStartedAt = Date.now();
      prev._willStall = false;
      prev.output = (prev.output ? prev.output + "\n" : "") + "[Retry iter #" + prev.iteration + "] " + String(prompt || "").slice(0, 180);
      recordDecision(m, {
        action: "retry_worker",
        targetWorkerId: prev.id,
        summary: "Retried " + prev.title + " (iter #" + prev.iteration + ")",
        reason: reason || "Revision requested",
      });
      return prev;
    }
    prev.iteration = (prev.iteration || 1) + 1;
    prev.status = "running";
    prev.error = null;
    prev.finishedAt = null;
    prev.lastActivityAt = nowIso();
    prev.prompt = String(prompt || prev.prompt).slice(0, MISSION_GOAL_LIMIT);
    dispatchLiveWorker(m, prev).catch((e) => {
      prev.status = "failed";
      prev.error = String(e.message || e).slice(0, 300);
      prev.finishedAt = nowIso();
      m._needsDecision = true;
    });
    recordDecision(m, {
      action: "retry_worker",
      targetWorkerId: prev.id,
      summary: "Retried " + prev.title + " (iter #" + prev.iteration + ")",
      reason: reason || "Revision requested",
    });
    return prev;
  }

  function isAutoReview(m) {
    // An explicitly configured co-pilot gate is still respected.
    return m.reviewOnly === true && Boolean(m.triggerId)
      && policyOf(m) !== "co_pilot" && !m.requireHumanApproval;
  }

  // Report-only audits publish the workers' full reports directly, like automatic reviews.
  function settleAudit(m) {
    if (!isReportOnlyAudit(m) || m.status !== "running") return false;
    if (policyOf(m) === "co_pilot" || m.requireHumanApproval) return false;
    if (m.auditNudged || (m.pendingNudges || []).length || (m.childMissionIds || []).length) return false;
    const workers = m.workers || [];
    if (!workers.length || workers.some((w) => !DONE_WORKER.has(w.status))) return false;
    const audit = auditReportOf(m);
    if (!audit) return false;
    if (m.requireIntegrationGate !== false && workers.some((w) => w.diffSummary?.changedFiles?.length)) return false;
    const lines = audit.report.split("\n");
    const countsAt = lines.findIndex((l) => /^#{1,6}\s*Counts\s*$/i.test(l.trim()));
    const counts = countsAt >= 0 ? lines.slice(countsAt + 1).find((l) => l.trim()) : "";
    const summary = oneLine("Audit report ready. " + String(counts || resultExcerpt(audit.report, 260)).split("**").join(""), 290);
    m._needsDecision = false;
    m._pendingCompleteResult = null;
    m.result = audit.report;
    recordDecision(m, { action: "complete", targetWorkerId: audit.workerId, summary, reason: "Report-only audit finished" });
    finishMission(m, "done", { summary });
    return true;
  }

  // Read-only review triggers publish the reviewer's report directly.
  function settleReview(m, force = false, reason = "") {
    if (settleAudit(m)) return true;
    if (!isAutoReview(m) || !ACTIVE_MISSION.has(m.status)) return false;
    const workers = m.workers || [];
    if (workers.some(isActiveWorker)) return false;
    const reviewers = workers.filter((w) => isReviewWorker(w));
    const w = reviewers[reviewers.length - 1] || null;
    const review = w && (DONE_WORKER.has(w.status) || FAIL_WORKER.has(w.status)) ? extractReview(w.output) : null;
    const attempts = reviewers.reduce((n, x) => n + Math.max(1, Number(x.iteration) || 1), 0);
    if (!review && w && FAIL_WORKER.has(w.status) && attempts < 2) {
      // Give an interrupted or failed reviewer one retry, including when the supervisor escalates.
      if (!force) return false;
      if (m.status === "waiting_human") {
        m.status = "running";
        if (m.escalation) m.escalation.resolvedAt = nowIso();
      }
      retryWorker(m, w.id, w.prompt || "Review the pull request again and end with Approve or Request changes.", "Retry interrupted reviewer once");
      save();
      broadcast(m);
      ensureTimer();
      return true;
    }
    if (!review && !force) {
      if (!w) return false;
      if (!DONE_WORKER.has(w.status) && !FAIL_WORKER.has(w.status)) return false;
    }

    const trustedGoal = String(m.goal || "").split("BEGIN UNTRUSTED PR TITLE")[0];
    const number = /pull request #(\d+)/i.exec(trustedGoal)?.[1]
      || /\/pull\/(\d+)(?:$|[/?#])/.exec(String(m.prUrl || ""))?.[1]
      || /PR review #(\d+)/i.exec(String(m.title || ""))?.[1];
    const prefix = number ? "PR #" + number + ": " : "";
    m._needsDecision = false;
    m._pendingCompleteResult = null;
    if (review) {
      m.review = { verdict: review.verdict, blockers: review.blockers.slice(0, 20).map((b) => b.slice(0, 1500)), workerId: w.id };
      m.result = review.report;
      const details = review.blockers.length ? " Blockers: " + review.blockers.map((b) => oneLine(b.replace(/\*\*/g, ""), 120)).join("; ") : "";
      const summary = oneLine(prefix + review.verdict + "." + details, 290);
      recordDecision(m, { action: "complete", targetWorkerId: w.id, summary, reason: "Reviewer finished with an explicit verdict" });
      finishMission(m, "done", { summary });
    } else {
      m.review = { verdict: null, blockers: [], workerId: w?.id || null };
      const detail = w?.error ? String(w.error) : String(reason || "The reviewer did not return an explicit Approve or Request changes verdict.");
      const summary = oneLine(prefix + "Inconclusive. No review verdict. " + detail, 290);
      m.result = summary;
      recordDecision(m, { action: "review_inconclusive", targetWorkerId: w?.id || null, summary, reason: "No parseable reviewer verdict" });
      finishMission(m, "failed", { error: summary, summary });
    }
    return true;
  }

  function escalateToHuman(m, question, reason) {
    if (isAutoReview(m)) {
      if (settleReview(m, true, reason || question)) return;
      if (ACTIVE_MISSION.has(m.status) && (m.workers || []).some(isActiveWorker)) {
        // Let the running reviewer finish; its result will settle the mission.
        recordDecision(m, { action: "observe", summary: "Reviewer is still running; waiting for its report", reason: oneLine(reason || question, 300) });
        save();
        broadcast(m);
        return;
      }
    }
    m.status = "waiting_human";
    m.escalation = {
      reason: String(reason || "Supervisor requested human approval").slice(0, 300),
      question: String(question || "Review mission progress and approve completion?").slice(0, 500),
      requestedAt: nowIso(),
      resolvedAt: null,
      decision: null,
      note: null,
    };
    recordDecision(m, {
      action: "escalate_to_human",
      summary: "Waiting for human approval: " + m.escalation.question.slice(0, 120),
      reason: m.escalation.reason,
    });
    save();
    broadcast(m);
    if (m.reviewOnly === true && m.triggerId && typeof triggersRef?.onMissionSettled === "function") {
      try { triggersRef.onMissionSettled(present(m)); } catch {}
    }
    if (memory.telegram && typeof memory.telegram.onMissionEscalation === "function") {
      Promise.resolve(memory.telegram.onMissionEscalation(present(m))).catch(() => {});
    }
    setTimeout(() => refresh?.(true), 60);
    stopTimerIfIdle();
  }

  async function executeActions(m, decision) {
    countedNodeTurns.delete(m);
    rejectedNodeTurns.delete(m);
    const actions = Array.isArray(decision?.actions) ? decision.actions : [];
    if (!actions.length && decision?.summary) {
      recordDecision(m, { action: "observe", summary: decision.summary });
      return;
    }
    for (const act of actions) {
      if (!ACTIVE_MISSION.has(m.status) || m.status === "waiting_human") break;
      const type = String(act?.type || "").toLowerCase();
      if (type === "spawn_worker") {
        spawnWorker(m, act, null, true);
      } else if (type === "steer_worker") {
        steerWorker(m, act.workerId, act.message, act.reason).catch(() => {});
      } else if (type === "retry_worker") {
        retryWorker(m, act.workerId, act.prompt, act.reason);
      } else if (type === "request_review") {
        const target = (m.workers || []).find((x) => x.id === act.workerId);
        spawnWorker(m, {
          title: act.title || ("Review: " + (target?.title || "worker output")),
          role: "reviewer",
          agentId: act.reviewerAgentId || act.agentId || null,
          parentWorkerId: target?.id || null,
          prompt: (act.prompt || "Review the work and verify tests/edge cases.") + (target?.output ? "\n\nWorker output:\n" + target.output.slice(-1500) : ""),
          reason: act.reason || "Quality review gate",
        }, null, true);
      } else if (type === "write_memory") {
        writeMemory(m, act, actorFromAction(m, act));
      } else if (type === "send_peer_message") {
        sendPeerMessage(m, act, "supervisor");
      } else if (type === "spawn_sub_mission") {
        spawnSubMission(m, act);
      } else if (type === "update_blackboard") {
        const added = mergeBlackboard(m, act, "supervisor");
        recordDecision(m, {
          action: "update_blackboard",
          summary: "Blackboard updated (" + added + " new item" + (added === 1 ? "" : "s") + ")",
          reason: act.reason || [...BLACKBOARD_KEYS, "lessons"].filter((k) => bbList(act[k] ?? (k === "lockedFiles" ? act.locked_files : null)).length).join(", ") || "Shared mission memory",
        });
      } else if (type === "escalate_to_human") {
        escalateToHuman(m, act.question, act.reason);
        return;
      } else if (type === "complete" && rejectedNodeTurns.has(m)) {
        recordDecision(m, { action: "observe", summary: "Completion skipped: a worker was rejected because its topology node is ambiguous" });
      } else if (type === "complete" && rollupCompletionBlock(m)) {
        const why = rollupCompletionBlock(m);
        recordDecision(m, { action: "complete_blocked", summary: "Completion blocked: " + oneLine(why, 220), reason: why });
        mergeBlackboard(m, { findings: ["Completion blocked: " + why] }, "server");
        maybeStartIntegration(m);
        m._needsDecision = false;
        return;
      } else if (type === "complete") {
        if (act.lessons) mergeLessons(m, act.lessons, "supervisor");
        if (m.requireIntegrationGate !== false) {
          const ctx = collectGateContext(m);
          if (ctx.branches.length > 0) {
            const gate = await executeGateCheck(m);
            if ((gate.conflicts && gate.conflicts.length > 0) || gate.status === "failed") {
              recordDecision(m, {
                action: "gate_blocked",
                summary: "Integration Gate blocked completion: " + gate.summary,
                reason: gate.conflicts.map((c) => c.branch + ": " + (c.files || []).join(", ")).join(" | ") || gate.summary,
              });
              if (policyOf(m) === "full_auto" && m.cycle < m.maxCycles) {
                m._gateFeedback = gate;
                m._needsDecision = true;
                return;
              }
              escalateToHuman(
                m,
                "Integration Gate blocked completion: " + gate.summary + ". Resolve conflicts or approve/stop.",
                "Merge conflict / build failure in Integration Gate"
              );
              return;
            }
          }
        }
        if (typeof act.result === "string" && act.result.trim()) m._pendingCompleteResult = act.result.trim().slice(0, 40000);
        if (policyOf(m) === "co_pilot" && !m._humanApproved) {
          m._pendingCompleteSummary = String(act.summary || decision.summary || "Mission goal achieved").slice(0, 500);
          escalateToHuman(m, "Supervisor proposes completion: " + m._pendingCompleteSummary.slice(0, 200) + " — approve to finalize?", "Co-pilot policy: human gate before completion");
          return;
        }
        recordDecision(m, {
          action: "complete",
          summary: String(act.summary || decision.summary || "Mission goal achieved"),
          reason: act.reason || "All workers and checks passed",
        });
        if (typeof act.result === "string" && act.result.trim()) m.result = act.result.trim().slice(0, 40000);
        finishMission(m, "done", { summary: act.summary || decision.summary || "Completed by supervisor." });
        return;
      }
    }
  }

  // ---------- Live Supervisor Turn (Paperclip / Local) ----------
  function buildSupervisorPrompt(m) {
    const agents = (memory.state?.agents || []).map((a) => ({ id: a.id, name: a.name, role: a.role || a.title || "" }));
    const workers = m.workers || [];
    const prUrl = missionPrUrl(m);
    const pr = m.prCheck && m.prCheck.url === prUrl ? m.prCheck : null;
    const prHead = pr?.headRefName || (prUrl ? (workers.filter((w) => w.prUrl === prUrl && w.branch).slice(-1)[0]?.branch || null) : null);
    const gate = m.integrationGate || emptyIntegrationGate();

    // Compact ledger: one line per worker, always kept in full (oldest lines dropped only as a last resort).
    const ledgerLines = [
      "WORKER LEDGER (" + workers.length + " worker" + (workers.length === 1 ? "" : "s") + "; id | role | agent | title | status | cycle | branch | PR | result):",
      ...workers.map((w) => "- " + [
        w.id,
        w.role,
        w.agentName || "-",
        oneLine(w.title, 80),
        w.status + (w.iteration > 1 ? " iter#" + w.iteration : ""),
        "c" + (w.cycleSpawned || 1),
        w.branch || "-",
        w.prUrl || "-",
        workerResultLine(w),
      ].join(" | ")),
    ];
    if (!workers.length) ledgerLines.push("- (none spawned yet)");

    const prLines = [
      "MISSION PR: " + (prUrl
        ? prUrl + " | state: " + (pr?.state || "unknown (not checked)") + " | head branch: " + (prHead || "unknown")
          + (pr?.filesCount != null ? " | files: " + pr.filesCount : "")
        : "none yet"),
      "INTEGRATION GATE: " + (gate.status || "idle") + (gate.summary ? " — " + oneLine(gate.summary, 200) : "")
        + (gate.baseRef ? " (baseRef: " + gate.baseRef + ")" : "")
        + (Array.isArray(gate.branchesChecked) && gate.branchesChecked.length ? " | branches: " + gate.branchesChecked.join(", ") : ""),
    ];
    if (m._gateFeedback) prLines.push("GATE FEEDBACK: " + oneLine(JSON.stringify(m._gateFeedback.conflicts || m._gateFeedback.summary || ""), 400));
    if (m._repetition?.stagnantCycles) prLines.push("PROGRESS: no new commits/PR/worker state change for " + m._repetition.stagnantCycles + " supervisor cycle(s).");
    if (m._ambiguousNodeMessage) prLines.push("SERVER REJECTED NODE: " + m._ambiguousNodeMessage);
    const blocked = (m.decisions || []).filter((d) => d.action === "skip_duplicate").slice(-3);
    for (const d of blocked) prLines.push("SERVER BLOCKED: " + oneLine(d.reason || d.summary, 300));

    // Details (with output tails) only for active workers and the most recent failed worker.
    const lastFailed = [...workers].reverse().find((w) => FAIL_WORKER.has(w.status)) || null;
    const detailWorkers = workers.filter((w) => isActiveWorker(w) || (lastFailed && w.id === lastFailed.id));
    const snapshot = {
      missionId: m.id,
      title: m.title,
      cycle: m.cycle,
      maxCycles: m.maxCycles,
      maxWorkers: m.maxWorkers,
      activeWorkers: workers.filter((w) => w.status === "running" || w.status === "queued").length,
      workersSpawned: workers.length,
      budgetCapUsd: m.budgetCapUsd,
      spentUsd: m.costUsd,
      tokensUsed: Math.round(Number(m.tokens || 0)),
      cachedTokens: Math.round(Number(m.cachedTokens || 0)),
      maxTokens: Number(m.maxTokens || 0) || null,
      fileLockConflicts: Array.isArray(m.fileLockConflicts) ? m.fileLockConflicts.slice(-15) : [],
      requireHumanApproval: m.requireHumanApproval,
      autonomyPolicy: policyOf(m),
      stuckTimeoutSec: m.stuckTimeoutSec || DEFAULT_STUCK_TIMEOUT_SEC,
      humanNudges: (m.pendingNudges || []).slice(-5),
      childMissionIds: m.childMissionIds || [],
      unreadMailboxCount: (m.mailbox || []).filter((x) => !x.delivered).length,
      availableAgents: agents.slice(0, 12),
      availableRoles: listValidRoles().map((r) => ({ id: r.id, name: r.name, baseType: r.baseType, modelTier: r.modelTier })),
      topologyNodes: (() => {
        const topo = lookupTopology(m.topologyId);
        if (!topo) return [];
        return (topo.nodes || []).filter((n) => n.kind === "agent").map((n) => {
          const links = describeNodeLinks(topo, n, { projectScopeId: m.projectScopeId, missionId: m.id });
          return {
            id: n.id,
            label: n.label,
            role: n.role || "worker",
            parent: controlParents(topo, n.id).map((p) => ({ id: p.id, label: p.label })),
            agentId: n.agentId || null,
            memories: links.memories.map((mem) => mem.label + " [" + mem.access + "]"),
          };
        });
      })(),
      workerDetails: detailWorkers.map((w) => ({
        id: w.id,
        title: w.title,
        role: w.role,
        status: w.status,
        iteration: w.iteration,
        parentWorkerId: w.parentWorkerId,
        elapsedSec: workerElapsedSec(w),
        heartbeatAgeSec: heartbeatAgeSec(w),
        stuckCount: w.stuckCount || 0,
        nudgeCount: w.nudgeCount || 0,
        respawnCount: w.respawnCount || 0,
        branch: w.branch || null,
        prUrl: w.prUrl || null,
        error: w.error,
        outputTail: String(w.output || "").slice(-SUPERVISOR_OUTPUT_TAIL_CHARS),
      })),
    };

    const injected = renderMemoryInjection(m, supervisorActor(m));
    const actionEnum = injected
      ? '"spawn_worker"|"steer_worker"|"retry_worker"|"request_review"|"send_peer_message"|"spawn_sub_mission"|"update_blackboard"|"write_memory"|"escalate_to_human"|"complete"'
      : '"spawn_worker"|"steer_worker"|"retry_worker"|"request_review"|"send_peer_message"|"spawn_sub_mission"|"update_blackboard"|"escalate_to_human"|"complete"';
    // Blackboard summary: newest entries first, capped per section so a bloated blackboard
    // (this mission reached 128 entries) cannot crowd out the state.
    const bbSummary = balancedBlackboardText(m, SUPERVISOR_BLACKBOARD_CAP * 2);
    const memoryText = injected
      ? (injected.includes("BLACKBOARD") ? summarizeInjectedMemory(m, injected) : injected + "\n\n" + bbSummary)
      : bbSummary;

    const head = [
      "You are the Supervisor Orchestrator for a Swarm Mission. Observe the current state and decide the next concrete actions.",
      "SINGLE-TURN DECISION: Do NOT run shell, file, search or git tools, and do NOT explore or read the repository. Everything you need is in the Mission State and Blackboard below. Decide in ONE turn and output the JSON immediately. Delegate all repository reading, coding and testing to workers (tell them which files/branches to inspect in their prompt).",
      "Respond ONLY with a JSON object matching:",
      '{ "summary": "short status", "actions": [ { "type": ' + actionEnum + ', ... } ] }',
      "Rules:",
      "- Spawn parallel workers for independent subtasks (up to maxWorkers). Every spawn_worker MUST set role to an id from availableRoles (unknown roles are rejected). When topologyNodes has multiple branches/nodes, pass \"nodeId\": \"<topologyNodeId>\" to pin the worker to that node's memory access and handbook.",
      "- Steer stuck workers or retry failed/rejected workers. Workers marked stuck had no heartbeat for stuckTimeoutSec.",
      "- Request a reviewer worker before completing important code changes.",
      "- Check the WORKER LEDGER before spawning: do not spawn or request_review a worker whose role and task already succeeded (the server blocks such duplicates and records why). If MISSION PR shows an open PR that satisfies the goal, emit complete instead of re-running finished work.",
      '- Record agreed decisions, contracts, locked files and findings via { "type": "update_blackboard", "decisions": [], "contracts": [], "lockedFiles": [], "findings": [] }.',
      '- Send peer-to-peer messages with { "type": "send_peer_message", "from": "<role|workerId>", "to": "<role|workerId>", "message": "..." } (requires a peer edge in topology).',
      '- Delegate a domain branch to a sub-supervisor with { "type": "spawn_sub_mission", "domain": "backend|frontend|...", "title": "...", "goal": "..." }.',
      ...(isSubMission(m) ? ["- " + CHILD_NO_PR_RULE.replace(/\n/g, " ")] : (m.rollupParent ? [PARENT_FLOW_RULE] : [])),
      ...(m._gateFeedback ? ['- INTEGRATION GATE BLOCKED PREVIOUS COMPLETE: resolve these merge conflicts before completing: ' + JSON.stringify(m._gateFeedback.conflicts || [])] : []),
      ...((m.fileLockConflicts || []).length ? ['- FILE LOCK CONFLICTS DETECTED: resolve or coordinate these locked-file edits before completing: ' + JSON.stringify(m.fileLockConflicts.slice(-5))] : []),
      ...MEMORY_LESSON_GUIDANCE.map((line) => "- " + line),
      ...(Array.isArray(m.lessonFeedback) && m.lessonFeedback.length
        ? ["- Ignored lessons (earlier valid lessons with the same keys are unchanged): " + m.lessonFeedback.map((f) => (f.key || "(unnamed)") + " — " + f.problem).join("; ")]
        : []),
      ...(Array.isArray(m.blackboard?.lessons) && m.blackboard.lessons.length
        ? ["- Lessons already recorded for future memory (reuse a key to correct one): " + m.blackboard.lessons.map((l) => l.key).join(", ")]
        : []),
      ...(injected ? ['- Write scoped memory with { "type": "write_memory", "scopeId": "<scopeId>", "key": "optional", "text": "..." }. Use the same durable-lesson rules as FUTURE MEMORY. Only scopes marked [READ/WRITE] accept writes. [READ-ONLY] or unconnected writes are rejected.'] : []),
      policyOf(m) === "co_pilot"
        ? "- Autonomy: co_pilot. Propose completion with complete; the owner approves before finalizing. Escalate when unsure."
        : policyOf(m) === "full_auto"
          ? "- Autonomy: full_auto. Emit complete once the goal is verified; do not wait for human approval unless budget or cycles run out."
          : "- Autonomy: guardrailed. Work autonomously within budget and worker limits; emit escalate_to_human on blockers or errors, and complete once verified.",
      isAutoReview(m) ? "- Automatic PR review: if the reviewer failed or was interrupted before a verdict, emit retry_worker once. Do not escalate_to_human or complete without a reviewer verdict." : "",
      m._jsonReminder ? "- IMPORTANT: your previous reply was not valid JSON. Reply with ONLY the JSON object, no prose." : "",
    ];

    const goalLines = String(m.goal || "").split("\n");
    const memoryLines = String(memoryText || "").split("\n");
    const stateLines = ["STATE JSON:", ...JSON.stringify(snapshot, null, 1).split("\n")];

    // Trim order (lowest priority first): worker detail tails inside STATE JSON, then older
    // blackboard/memory lines, then STATE JSON. Goal, ledger, PR and gate state are pinned.
    const inputLines = renderInputsBlock(m, supervisorActor(m)).split("\n").filter((l, i, arr) => !(arr.length === 1 && l === ""));
    const rules = rulesForMission(m);
    const rulesBlock = rules ? renderProjectRulesBlock(rules) : "";
    const reserve = rulesBlock ? Math.min(rulesBlock.length + 2, Math.floor(SUPERVISOR_PROMPT_CAP / 2)) : 0;
    const fitted = fitSections([
      { lines: head, priority: 100, minLines: head.length },
      { lines: ["GOAL:", ...goalLines], priority: 100, minLines: goalLines.length + 1 },
      ...(inputLines.length ? [{ lines: inputLines, priority: 97, keep: "head", minLines: Math.min(inputLines.length, 4) }] : []),
      { lines: ledgerLines, priority: 95, keep: "tail", minLines: 1 },
      { lines: prLines, priority: 100, minLines: prLines.length },
      { lines: stateLines, priority: 70, keep: "head", minLines: stateLines.length },
      { lines: memoryLines, priority: 60, keep: "head", minLines: Math.min(memoryLines.length, 6) },
    ], Math.max(1, SUPERVISOR_PROMPT_CAP - reserve), "\n\n");
    const withRules = rules ? applyProjectRulesPrompt(fitted, rules, SUPERVISOR_PROMPT_CAP) : fitted;
    const audit = isReportOnlyAudit(m) ? auditReportOf(m) : null;
    if (audit) return withRules + "\n\nFULL AUDIT REPORT (the server stores this full report as the mission result on completion):\n" + audit.report;
    return withRules;
  }

  function supervisorSystemPrompt() {
    return "You are the Supervisor Orchestrator for a Swarm Mission. You do not use tools. Reply with ONLY one JSON object describing the next actions, based purely on the Mission State and Blackboard in the user message.";
  }

  function extractJsonObject(text) {
    const raw = String(text || "").trim();
    if (!raw) return null;
    try { return JSON.parse(raw); } catch {}
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced?.[1]) { try { return JSON.parse(fenced[1].trim()); } catch {} }
    const a = raw.indexOf("{");
    const b = raw.lastIndexOf("}");
    if (a >= 0 && b > a) { try { return JSON.parse(raw.slice(a, b + 1)); } catch {} }
    return null;
  }

  // One OpenAI-compatible /chat/completions call per supervisor cycle.
  async function callSupervisorApi(m, prompt) {
    const ctrl = new AbortController();
    m._supervisorApiAbort = ctrl;
    const timer = setTimeout(() => ctrl.abort(), 120000);
    try {
      const res = await fetch(SUPERVISOR_API_BASE + "/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + SUPERVISOR_API_KEY },
        body: JSON.stringify({
          model: SUPERVISOR_MODEL,
          response_format: { type: "json_object" },
          temperature: 0.2,
          messages: [
            { role: "system", content: supervisorSystemPrompt() },
            { role: "user", content: prompt },
          ],
        }),
        signal: ctrl.signal,
      });
      const bodyText = await res.text();
      let data = null;
      try { data = JSON.parse(bodyText); } catch { data = null; }
      if (!res.ok) throw new Error("Supervisor API " + res.status + ": " + String(data?.error?.message || data?.error || bodyText).slice(0, 200));
      const content = data?.choices?.[0]?.message?.content;
      const text = typeof content === "string" ? content : content != null ? JSON.stringify(content) : "";
      const usage = data?.usage || {};
      const promptTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
      const completionTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
      const cachedTokens = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens ?? 0) || 0;
      return { text, promptTokens, completionTokens, cachedTokens, parsed: extractJsonObject(text) };
    } finally {
      clearTimeout(timer);
      if (m._supervisorApiAbort === ctrl) m._supervisorApiAbort = null;
    }
  }

  async function runApiSupervisorTurn(m, prompt) {
    m._supervisorApiInFlight = true;
    try {
      const out = await callSupervisorApi(m, prompt);
      const uncachedPrompt = Math.max(0, out.promptTokens - (out.cachedTokens || 0));
      const tokens = uncachedPrompt + out.completionTokens;
      m._supervisorApiTokens = Number(m._supervisorApiTokens || 0) + tokens;
      m._supervisorApiCachedTokens = Number(m._supervisorApiCachedTokens || 0) + (out.cachedTokens || 0);
      m.supervisorRun.usage = { promptTokens: out.promptTokens, completionTokens: out.completionTokens, cachedTokens: out.cachedTokens, billableTokens: tokens, totalTokens: out.promptTokens + out.completionTokens };
      m.supervisorRun.status = "succeeded";
      m.supervisorRun.finishedAt = nowIso();
      if (m.status !== "running") return;
      const text = out.parsed ? JSON.stringify(out.parsed) : out.text;
      await handleSupervisorOutput(m, text);
    } catch (e) {
      m.supervisorRun.status = "failed";
      m.supervisorRun.finishedAt = nowIso();
      if (m.status !== "running") return;
      recordDecision(m, { action: "error", summary: "Supervisor API call failed: " + String(e.message || e).slice(0, 160) });
      const hasActive = (m.workers || []).some((w) => ACTIVE_WORKER.has(w.status));
      if (!hasActive && policyOf(m) !== "full_auto") {
        escalateToHuman(m, "Supervisor API call failed: " + String(e.message || e).slice(0, 160) + ". Approve to retry, or nudge with guidance.", "Supervisor error");
      } else {
        m._needsDecision = true;
      }
    } finally {
      m._supervisorApiInFlight = false;
      syncUsage(m);
      recomputeTotals(m);
      refreshLatestCycleMetric(m);
      save();
      broadcast(m);
    }
  }

  // ---------- PR-aware completion + repetition detector ----------
  async function refreshPrCheck(m, { force = false } = {}) {
    const url = missionPrUrl(m);
    if (!url) return null;
    const otherPrs = m.reviewOnly === true ? null : otherMissionPrUrls(m);
    const contested = isForeignOrStalePr(m, { url, ...(m.prCheck?.url === url ? m.prCheck : {}) }, { otherMissionPrs: otherPrs });
    const prev = m.prCheck && m.prCheck.url === url ? m.prCheck : null;
    if (!contested && !force && prev && Date.now() - (prev.checkedAtMs || 0) < PR_CHECK_TTL_MS) return prev;
    const repoPath = collectGateContext(m).repoPath || m.repoPath || null;
    const info = await viewPr(url, repoPath);
    const check = {
      url,
      checkedAt: nowIso(),
      checkedAtMs: Date.now(),
      available: Boolean(info),
      state: info?.state ? String(info.state).toUpperCase() : (prev?.state || null),
      headRefName: info?.headRefName || prev?.headRefName || null,
      createdAt: info?.createdAt || prev?.createdAt || null,
      mergedAt: info?.mergedAt || prev?.mergedAt || null,
      filesCount: Array.isArray(info?.files) ? info.files.length : (prev?.filesCount ?? null),
      commitsCount: Array.isArray(info?.commits) ? info.commits.length : (prev?.commitsCount ?? null),
      headOid: Array.isArray(info?.commits) && info.commits.length ? (info.commits[info.commits.length - 1]?.oid || null) : (prev?.headOid || null),
    };
    if (isForeignOrStalePr(m, check, { otherMissionPrs: otherPrs })) {
      rejectMissionPr(m, url);
      return null;
    }
    m.prCheck = check;
    return check;
  }

  function prFingerprint(m) {
    const c = m.prCheck;
    if (!c) return "";
    return [c.url, c.state || "", c.headRefName || "", c.headOid || "", c.commitsCount ?? "", c.filesCount ?? ""].join(":");
  }

  // Everything that counts as mission progress; supervisor cycles alone do not.
  function progressSignature(m) {
    const workers = (m.workers || []).map((w) => [
      w.id, w.status, w.iteration || 1, w.branch || "", w.prUrl || "", diffStatOf(w.diffSummary) || "",
    ].join(":"));
    return [missionPrUrl(m) || "", prFingerprint(m), workers.join("|")].join("||");
  }

  function gatePassed(gate) {
    return Boolean(gate) && (gate.status === "passed" || gate.status === "skipped") && !(gate.conflicts && gate.conflicts.length);
  }

  function prReadyKey(m, check) {
    return [check?.url || missionPrUrl(m), check?.headOid || "", check?.commitsCount ?? ""].join("@");
  }

  // Mission has a PR and nothing is running: verify the PR, run the integration gate, then finish
  // (full_auto) or ask the owner. Returns true when it completed or escalated the mission.
  async function maybeCompleteFromPr(m) {
    // Review-only missions (e.g. PR review triggers) inspect an existing PR; it is not their deliverable.
    if (m.reviewOnly === true) return false;
    if (isSubMission(m)) return false;
    const url = missionPrUrl(m);
    if (!url || m.cycle < 1) return false;
    if (m.rollupParent && m.integration?.status !== "verified") return false;
    const workers = m.workers || [];
    if (!workers.length || workers.some(isActiveWorker)) return false;
    if ((m.pendingNudges || []).length) return false;
    const check = await refreshPrCheck(m);
    if (m.status !== "running") return false;
    if (!check || check.state === "CLOSED") return false;
    const key = prReadyKey(m, check);
    // The owner already saw this PR state and chose to continue (nudge/approve): let the supervisor decide.
    if (m._prReadyHandledKey === key) return false;
    const merged = check?.state === "MERGED";
    const reviewed = workers.some((w) => isReviewWorker(w) && DONE_WORKER.has(w.status));
    // A PR opened mid-mission (e.g. a backend-only PR) is not enough on its own: wait for a
    // successful review, a merged PR, or repeated cycles without progress.
    const stagnant = (m._repetition?.stagnantCycles || 0) >= 2;
    if (!merged && !reviewed && !stagnant) return false;

    let gate = m.integrationGate || null;
    if (m.requireIntegrationGate !== false) {
      gate = await executeGateCheck(m);
      if (m.status !== "running") return false;
      const gateSig = key + "|" + gate.status + "|" + (gate.summary || "");
      if (m._prGateLoggedSig !== gateSig) recordDecision(m, {
        action: "integration_gate",
        summary: "Integration Gate auto-run for " + url + " (" + gate.status + "): " + gate.summary,
        reason: (gate.conflicts || []).map((c) => c.branch + ": " + (c.files || []).join(", ")).join(" | ") || gate.summary,
      });
      m._prGateLoggedSig = gateSig;
      // "skipped" only counts when there was simply nothing local to merge; a missing repo
      // means the gate could not verify anything, so leave the decision to the supervisor/owner.
      const skippedUnverified = gate.status === "skipped" && /repository path not found|not a git repository/i.test(String(gate.reason || gate.summary || ""));
      if (!gatePassed(gate) || skippedUnverified) {
        if (m._prGateFailedKey !== key) {
          m._prGateFailedKey = key;
          m._gateFeedback = gate;
          mergeBlackboard(m, { findings: ["Integration Gate for " + url + " did not pass: " + oneLine(gate.summary, 200)] }, "server");
        }
        return false;
      }
    }
    m._prReadyHandledKey = key;
    const prLabel = url + (check?.state ? " (" + check.state.toLowerCase() + (check.headRefName ? ", " + check.headRefName : "") + ")" : "");
    if (policyOf(m) === "full_auto") {
      recordDecision(m, {
        action: "complete",
        summary: "PR ready and integration gate " + (gate?.status || "not required") + "; completed automatically (full_auto): " + prLabel,
        reason: "Mission PR exists, no active workers, gate passed",
      });
      finishMission(m, "done", { summary: "Completed automatically: PR " + prLabel + " is ready and the integration gate passed." });
      return true;
    }
    m._pendingCompleteSummary = ("PR ready: " + prLabel).slice(0, 500);
    escalateToHuman(m, "PR ready — approve? " + prLabel + ". Approve to complete the mission, or Nudge to continue.", "Mission PR is ready for approval");
    if (m.escalation) m.escalation.kind = "pr_ready";
    if (triggersRef && typeof triggersRef.onInternalEvent === "function") {
      try { triggersRef.onInternalEvent("mission.pr_ready", { mission: present(m) }); } catch {}
    }
    return true;
  }

  // A rollup parent waiting on sub-missions or on its integration is not stalled.
  function rollupWaitingOnWork(m) {
    if (!m.rollupParent) return false;
    const st = childrenState(m, rollupMissions());
    if (st.total && !st.allFinished) return true;
    const status = m.integration?.status;
    return ["running", "retrying", "verifying"].includes(status);
  }

  // Count consecutive supervisor cycles without new workers, status changes, commits or PR changes.
  function updateRepetition(m) {
    const sig = progressSignature(m);
    const rep = m._repetition || { sig: null, stagnantCycles: 0 };
    if (rep.sig !== null && rep.sig === sig) rep.stagnantCycles += 1;
    else rep.stagnantCycles = 0;
    rep.sig = sig;
    m._repetition = rep;
    return rep.stagnantCycles;
  }

  function maybeEscalateRepetition(m) {
    const rep = m._repetition;
    if (rollupWaitingOnWork(m)) {
      if (rep) rep.stagnantCycles = 0;
      return false;
    }
    if (!rep || rep.stagnantCycles < REPETITION_CYCLE_LIMIT) return false;
    if ((m.workers || []).some(isActiveWorker)) return false;
    if ((m.pendingNudges || []).length) return false;
    if (m._repetitionEscalatedSig === rep.sig) return false;
    m._repetitionEscalatedSig = rep.sig;
    const url = missionPrUrl(m);
    recordDecision(m, {
      action: "repetition_detected",
      summary: "No progress for " + rep.stagnantCycles + " supervisor cycles; asking the owner instead of spawning more workers",
      reason: "No new workers, commits or PR changes",
    });
    escalateToHuman(
      m,
      "Mission made no progress for " + rep.stagnantCycles + " supervisor cycles (no new commits, PR changes or worker state changes)."
        + (url ? " PR: " + url + "." : "") + " Approve to complete, Nudge with guidance, or Reject to stop.",
      "Repeated supervisor cycles without progress"
    );
    if (m.escalation) m.escalation.kind = "no_progress";
    m._pendingCompleteSummary = "Completed after no-progress check (approved by owner).";
    return true;
  }

  async function dispatchSupervisorTurn(m) {
    if (settleReview(m)) return;
    if (m.cycle >= m.maxCycles) {
      escalateToHuman(
        m,
        "Reached max cycles (" + m.maxCycles + "). Approve to extend by +10 cycles and continue, or Reject to stop.",
        "Max cycles reached (" + m.cycle + "/" + m.maxCycles + ")"
      );
      if (m.escalation) m.escalation.kind = "max_cycles";
      return;
    }
    const adapter = getActiveAdapter();
    const agents = memory.state?.agents || [];
    const mode = resolveSupervisorMode(m);
    const supAgent = matchAgent(agents, m.supervisorAgentId, "architect|lead|supervisor|planner");
    if (!supAgent && mode !== "api") {
      finishMission(m, "failed", { error: "No supervisor agent available" });
      return;
    }
    if (supAgent) {
      m.supervisorAgentId = supAgent.id;
      m.supervisorAgentName = supAgent.name;
    } else if (mode === "api") {
      m.supervisorAgentName = m.supervisorAgentName || ("API · " + SUPERVISOR_MODEL);
    }
    // Previous cycle's supervisor issue is finished: close it so automation cannot re-wake it.
    await closePriorSupervisorIssues(m);
    if (m.status !== "running") return;
    m.cycle = (m.cycle || 0) + 1;
    m._needsDecision = false;
    m._lastDecisionAt = Date.now();
    const prompt = buildSupervisorPrompt(m);
    m.pendingNudges = [];
    m.supervisorRun = { status: "running", cycle: m.cycle, startedAt: nowIso(), issueId: null, runId: null, mode };
    m.supervisorModeActive = mode;
    save();
    broadcast(m);

    if (mode === "api") {
      // No Paperclip/local supervisor issue or run is created in API mode.
      await runApiSupervisorTurn(m, prompt);
      return;
    }

    try {
      const created = await adapter.createTask({
        title: ("[Supervisor · Cycle " + m.cycle + "] " + m.title).slice(0, 180),
        description: prompt,
        priority: "high",
        status: "todo",
        assigneeAgentId: supAgent.id,
        wake: true,
        source: "mission_supervisor",
        projectId: (Array.isArray(m.projectIds) && m.projectIds[0]) || null,
        missionId: m.id,
      });
      m.supervisorRun.issueId = created?.id || null;
      m.supervisorRun.runId = created?.runId || null;
      m.supervisorIssueIds = pushUnique(m.supervisorIssueIds, m.supervisorRun.issueId);
      if (!ACTIVE_MISSION.has(m.status)) {
        // Mission stopped while the supervisor issue was being created.
        cancelMissionRuns(m, { closeIssues: true }).catch(() => {});
      }
      save();
      broadcast(m);
    } catch (e) {
      m.supervisorRun.status = "failed";
      m.supervisorRun.finishedAt = nowIso();
      const message = "Supervisor dispatch failed: " + String(e.message || e).slice(0, 140);
      recordDecision(m, { action: "error", summary: message });
      // Keep in-flight workers running; their completion wakes the supervisor again.
      // With no active workers, nothing can wake it, so end the mission instead of leaving it running forever.
      const hasActive = (m.workers || []).some(isActiveWorker);
      if (m.status === "running" && !hasActive) finishMission(m, "failed", { error: message, summary: message });
      else {
        save();
        broadcast(m);
      }
    }
  }

  // ---------- Demo Simulation Loop ----------
  async function tickDemoMission(m) {
    const workers = m.workers || [];
    let changed = false;

    if (await applyStuckWatchdog(m)) changed = true;

    // 1. Advance active demo workers
    for (const w of workers) {
      if (w.status !== "running") continue;
      const elapsed = Math.max(0, (Date.now() - (w._simStartedAt || Date.now())) / 1000);
      const dur = Math.max(0.08, w._simDurationSec || 4);
      const pct = Math.min(1, elapsed / dur);
      const nextTokens = Math.round((w._simTargetTokens || 14000) * pct);
      if (nextTokens !== w.tokens) w.lastActivityAt = nowIso();
      w.tokens = nextTokens;
      w.cachedTokens = Math.round(nextTokens * 4.5);
      w.costUsd = Math.round((w._simTargetCost || 0.4) * pct * 1000) / 1000;

      // Simulate one worker stalling mid-run so Supervisor visibly steers it
      if (w._willStall && pct >= 0.45) {
        w.status = "stuck";
        w._willStall = false;
        w.output = "Waiting on schema clarification for " + w.title + "…";
        m._needsDecision = true;
        changed = true;
        continue;
      }

      if (pct >= 1) {
        w.status = "succeeded";
        w.finishedAt = nowIso();
        w.tokens = w._simTargetTokens || 14000;
        w.cachedTokens = Math.round(w.tokens * 4.5);
        w.costUsd = w._simTargetCost || 0.4;
        if (w.integrator && m.integration) {
          w.branch = m.integration.branch;
          if (!isSubMission(m)) w.prUrl = "https://github.com/Loafer19/swarm-dashboard/pull/" + (200 + Number(m.integration.attempts || 1));
        } else if (isCodeWorker(w)) {
          const prNum = 100 + ((m.workers || []).indexOf(w) + 1);
          w.prUrl = isSubMission(m) ? null : "https://github.com/Loafer19/swarm-dashboard/pull/" + prNum;
          if (!m.prUrl && !isSubMission(m) && !(m.rollupParent && !w.integrator)) m.prUrl = w.prUrl;
          w.diffSummary = {
            changedFiles: ["server/store/missions.js", "web/src/features/MissionsPanel.jsx"],
            insertions: 142,
            deletions: 28,
            branch: w.branch || ("feat/" + w.id),
          };
          detectFileLockConflicts(m, w, w.diffSummary.changedFiles);
        }
        w.output = isReviewWorker(w)
          ? "Review complete: diff verified, edge cases covered, build & smoke tests green."
          : "Implemented " + w.title + " for mission goal. Opened " + (w.prUrl || "branch") + ". All unit checks passing.";
        m._needsDecision = true;
        changed = true;
      }
    }

    if (checkBudget(m)) return;
    if (m.rollupParent) { try { maybeStartIntegration(m); } catch {} }
    settleIntegrators(m);

    // 2. Decide & act in demo mode
    const stuckWorkers = workers.filter((w) => w.status === "stuck");
    const runningWorkers = workers.filter((w) => ACTIVE_WORKER.has(w.status));
    const doneCoders = workers.filter((w) => isCodeWorker(w) && DONE_WORKER.has(w.status));
    const reviewers = workers.filter((w) => isReviewWorker(w));

    // Cycle 1: initial fan-out of parallel workers
    if (m.cycle === 0) {
      m.cycle = 1;
      const plan = [
        { title: "Backend API & Store", role: "coder", prompt: "Implement backend engine for: " + m.goal, _willStall: true },
        { title: "UI Graph & Controls", role: "coder", prompt: "Build frontend view for: " + m.goal },
        { title: "Integration Tests", role: "qa", prompt: "Verify edge cases and smoke tests for: " + m.goal },
      ];
      const count = Math.min(m.maxWorkers, m.requireHumanApproval && m.maxWorkers >= 4 ? 3 : Math.max(1, Math.min(2, m.maxWorkers)));
      for (const spec of plan.slice(0, count)) spawnWorker(m, spec);
      recordCycleMetric(m, { cycle: m.cycle, actionCount: count, summary: "Initial fan-out (" + count + " workers)" });
      changed = true;
    } else if (stuckWorkers.length) {
      // Cycle 2: Supervisor catches stuck worker and steers it
      m.cycle = Math.min(m.maxCycles, m.cycle + 1);
      for (const sw of stuckWorkers) {
        steerWorker(m, sw.id, "Use the existing adapter contract and proceed with default schema.", "Detected stalled worker");
      }
      recordCycleMetric(m, { cycle: m.cycle, actionCount: stuckWorkers.length, summary: "Steered " + stuckWorkers.length + " stalled worker(s)" });
      changed = true;
    } else if ((m.pendingNudges || []).length) {
      // Process human nudge immediately
      m.cycle = Math.min(m.maxCycles, m.cycle + 1);
      const nudge = m.pendingNudges.shift();
      recordDecision(m, {
        action: "human_nudge",
        summary: "Applied human guidance: " + String(nudge.message || "").slice(0, 120),
        reason: "Nudge from " + (nudge.via || "ui"),
      });
      changed = true;
    } else if (!runningWorkers.length && doneCoders.length && !reviewers.length && workers.length < m.maxWorkers && m.cycle < m.maxCycles) {
      // Cycle 3: Spawn Reviewer linked to primary coder worker
      m.cycle = Math.min(m.maxCycles, m.cycle + 1);
      const primary = doneCoders[0];
      spawnWorker(m, {
        title: "Reviewer & QA Gate",
        role: "reviewer",
        parentWorkerId: primary.id,
        prompt: "Review outputs of all completed workers against goal: " + m.goal,
        reason: "All implementation workers finished; running verification review.",
      });
      recordCycleMetric(m, { cycle: m.cycle, actionCount: 1, summary: "Spawned Reviewer & QA Gate" });
      changed = true;
    } else if (!runningWorkers.length && workers.length > 0 && (reviewers.length > 0 || workers.length >= m.maxWorkers || m.cycle >= m.maxCycles)) {
      // Cycle 4: Escalate to human or complete
      m.cycle = Math.min(m.maxCycles, m.cycle + 1);
      recordCycleMetric(m, { cycle: m.cycle, actionCount: 1, summary: m.requireHumanApproval && !m._humanApproved ? "Human approval gate" : "Finalized mission" });
      if (m.requireHumanApproval && !m._humanApproved) {
        escalateToHuman(
          m,
          "All " + workers.length + " workers & review checks passed ($" + m.costUsd.toFixed(2) + "). Approve to mark mission complete?",
          "Final human approval gate"
        );
        return;
      }
      recordDecision(m, {
        action: "complete",
        summary: "All workers & review verified. Mission complete.",
        reason: "Goal achieved within budget",
      });
      const rollupBlock = rollupCompletionBlock(m);
      if (rollupBlock) {
        recordDecision(m, { action: "complete_blocked", summary: "Completion blocked: " + oneLine(rollupBlock, 220), reason: rollupBlock });
        maybeStartIntegration(m);
        return;
      }
      finishMission(m, "done", { summary: "Completed across " + workers.length + " workers in " + m.cycle + " supervisor cycles." });
      return;
    }

    if (changed) {
      recomputeTotals(m);
      save();
      broadcast(m);
    }
  }

  // ---------- Live Observation (Paperclip / Local) ----------
  async function observeLiveMission(m) {
    const adapter = getActiveAdapter();
    const stateRuns = memory.state?.runs || [];
    const localRuns = m.adapterMode === "local" && typeof adapter.peekRuns === "function" ? adapter.peekRuns() : [];
    const allRuns = m.adapterMode === "local" ? localRuns : stateRuns;
    let changed = false;

    const findRun = (item) => {
      const follow = item._selfCheckFollowUp;
      if (follow?.awaitingRun && follow.iteration === (item.iteration || 1) && follow.issueId === (item.issueId || null)) {
        const next = allRuns.find((r) => follow.issueId && r.issueId === follow.issueId && !follow.previousIds.includes(r.id));
        if (!next) return null;
        item.runId = next.id;
        follow.awaitingRun = false;
        return next;
      }
      if (item.runId) {
        const byId = allRuns.find((r) => r.id === item.runId);
        if (byId) return byId;
      }
      if (item.issueId) {
        const byIssue = allRuns.find((r) => r.issueId === item.issueId);
        if (byIssue) return byIssue;
      }
      return null;
    };

    // Resolve the agent's real answer for a run: run result fields, issue comments,
    // then a wide slice of logs with Paperclip runner lifecycle noise filtered out.
    const readRunOutput = async (runOrId, item = null) => {
      const run = runOrId && typeof runOrId === "object" ? runOrId : null;
      const runId = run ? run.id : runOrId;
      if (!runId && !item?.issueId) return "";
      try {
        if (m.adapterMode === "local") {
          // Keep the adapter's complete final answer for an audit instead of combining it with truncated log copies.
          if (isReportOnlyAudit(m) && item && (m.workers || []).includes(item)
              && typeof run?.result === "string" && run.result.trim()) return run.result.trim();
          const direct = runResultText(run);
          let comments = "";
          const issueId = run?.issueId || item?.issueId;
          if (issueId && typeof adapter.getComments === "function") {
            try { comments = agentCommentText(adapter.getComments(issueId), { since: run?.startedAt || item?.startedAt }); } catch { comments = ""; }
          }
          let streamText = "";
          let logs = "";
          if (runId) {
            const rows = await adapter.getRunLog(runId, { sinceSeq: -1 });
            const extracted = [];
            for (const row of rows || []) {
              const p = row?.payload;
              if (p && typeof p === "object") {
                if (p.type === "result" && typeof p.result === "string" && p.result.trim()) {
                  extracted.push(p.result.trim());
                } else if (p.type === "assistant" && Array.isArray(p.message?.content)) {
                  const t = p.message.content.filter((c) => c?.type === "text" && c.text).map((c) => c.text.trim()).join("\n");
                  if (t) extracted.push(t);
                }
              }
            }
            if (extracted.length) streamText = extracted.slice(-3).join("\n\n").slice(-64000);
            logs = meaningfulLogText(rows, { dropStderr: false });
            return pickOutput(direct, ...extracted.slice(-4).reverse(), streamText, comments, logs);
          }
          return pickOutput(direct, streamText, comments, logs);
        }
        const direct = runResultText(run);
        let dbText = "";
        let issueId = run?.issueId || item?.issueId || null;
        if (runId) {
          const db = await fetchPaperclipRunResult(runId);
          dbText = db.text || "";
          issueId = issueId || db.issueId;
        }
        let comments = "";
        if (issueId) {
          const list = await fetchPaperclipIssueComments(issueId);
          comments = agentCommentText(list, { since: run?.startedAt || item?.dispatchedAt || null });
        }
        let logs = "";
        if (runId) {
          const rows = await fetchLogs([runId]);
          logs = meaningfulLogText(rows);
        }
        return pickOutput(direct, dbText, comments, logs);
      } catch {
        return "";
      }
    };

    // Check workers
    for (const w of m.workers || []) {
      if (!ACTIVE_WORKER.has(w.status) && w.status !== "stuck") continue;
      const r = findRun(w);
      if (!r) continue;
      if (!w.runId) w.runId = r.id;
      const cost = Number(r.costUsd ?? (r.costCents != null ? r.costCents / 100 : w.costUsd) ?? 0);
      const tokens = runActiveTokens(r);
      const outAt = r.lastOutputAt || null;
      if (r.branch && r.branch !== w.branch) { w.branch = r.branch; changed = true; }
      if (r.diffSummary && typeof r.diffSummary === "object") {
        w.diffSummary = r.diffSummary;
        if (Array.isArray(r.diffSummary.changedFiles) && r.diffSummary.changedFiles.length) {
          if (detectFileLockConflicts(m, w, r.diffSummary.changedFiles).length) changed = true;
        }
      }
      const foundPr = detectedWorkerPr(m, w, r.prUrl, r.result, r.stdoutTail, r.stderrTail, w.output);
      if (foundPr && foundPr !== w.prUrl) { w.prUrl = foundPr; if (!isSubMission(m) && !(m.rollupParent && !w.integrator)) m.prUrl = foundPr; changed = true; }
      if (m.adapterMode === "local" && w.runId && typeof adapter.getRunDiff === "function" && RUN_ACTIVE.has(r.status)) {
        const nowMs = Date.now();
        if (!w._diffAt || nowMs - w._diffAt > 8000) {
          w._diffAt = nowMs;
          try {
            const live = await adapter.getRunDiff(w.runId);
            if (live?.diffSummary && typeof live.diffSummary === "object") {
              const prevStat = diffStatOf(w.diffSummary);
              w.diffSummary = live.diffSummary;
              if (diffStatOf(live.diffSummary) !== prevStat) changed = true;
              if (Array.isArray(live.diffSummary.changedFiles) && live.diffSummary.changedFiles.length) {
                if (detectFileLockConflicts(m, w, live.diffSummary.changedFiles).length) changed = true;
              }
            }
            if (live?.branch && live.branch !== w.branch) { w.branch = live.branch; changed = true; }
            const livePr = live?.prUrl ? detectedWorkerPr(m, w, live.prUrl) : null;
            if (livePr && livePr !== w.prUrl) {
              w.prUrl = livePr;
              if (!m.prUrl && !isSubMission(m) && !(m.rollupParent && !w.integrator)) m.prUrl = livePr;
              changed = true;
            }
          } catch { /* a live diff is optional while the run is still going */ }
        }
      }
      if (r.error) {
        const sig = String(r.error).trim().slice(0, 140);
        if (sig && sig === w._lastErrorSig) w._errorRepeatCount = (w._errorRepeatCount || 1) + 1;
        else { w._lastErrorSig = sig; w._errorRepeatCount = 1; }
      }
      if (!w.lastActivityAt) w.lastActivityAt = w.startedAt || nowIso();
      const heartbeat = cost !== w.costUsd || tokens !== w.tokens || (outAt && outAt !== w._lastOutputAt);
      // Usage itself is summed across all runs of the worker issue by syncUsage() below.
      if (cost !== w._lastRunCost || tokens !== w._lastRunTokens) { w._lastRunCost = cost; w._lastRunTokens = tokens; changed = true; }
      if (heartbeat) {
        w.lastActivityAt = nowIso();
        if (outAt) w._lastOutputAt = outAt;
        if (w.status === "stuck" && w._stuckByWatchdog && ACTIVE_WORKER.has(r.status)) {
          w.status = "running";
          w._stuckByWatchdog = false;
        }
        changed = true;
      }

      if (r.stuck && w.status !== "stuck") {
        noteAdapterStuck(w);
        w.stuckCount = (w.stuckCount || 0) + 1;
        m._needsDecision = true;
        changed = true;
      } else if (DONE_WORKER.has(r.status)) {
        w.status = "succeeded";
        w.finishedAt = nowIso();
        w.output = await readRunOutput(r, w);
        const follow = w._selfCheckFollowUp;
        const newSelfCheckOutput = w.output;
        const hasPreviousSelfCheckOutput = follow && !follow.completed && follow.iteration === (w.iteration || 1);
        if (hasPreviousSelfCheckOutput) {
          w.output = mergeSelfCheckOutput(follow.previousOutput, w.output);
          follow.completed = true;
          delete follow.previousOutput;
        }
        w.lastOutputLen = String(w.output || "").length;
        // Read the finished diff before the self-check, so domain checks are judged on the files actually changed.
        if (m.adapterMode === "local" && w.runId && typeof adapter.getRunDiff === "function") {
          try {
            const diffRes = await adapter.getRunDiff(w.runId);
            if (diffRes?.diffSummary) {
              w.diffSummary = diffRes.diffSummary;
              if (Array.isArray(diffRes.diffSummary.changedFiles) && diffRes.diffSummary.changedFiles.length) {
                detectFileLockConflicts(m, w, diffRes.diffSummary.changedFiles);
              }
            }
            if (diffRes?.branch) w.branch = diffRes.branch;
            const diffPr = diffRes?.prUrl ? detectedWorkerPr(m, w, diffRes.prUrl) : null;
            if (diffPr) { w.prUrl = diffPr; if (!isSubMission(m) && !(m.rollupParent && !w.integrator)) m.prUrl = diffPr; }
            w._diffReadAtDone = true;
          } catch {}
        }
        if (selfCheckOn(m) && selfCheckApplies(w, m)) {
          const nudged = (w.selfCheckNudges || 0) > 0 && w._selfCheckNudgedIteration === (w.iteration || 1);
          const res = checksForCoder(m, w, { afterWork: true });
          w._selfCheckRes = res;
          const sc = storeSelfCheck(w, newSelfCheckOutput, nudged, expectedFor(res));
          if (!nudged && needsNudge(sc)) {
            // Hold the worker as running until the single follow-up finishes; the supervisor is not woken yet.
            if (await sendSelfCheckNudge(m, w, r, allRuns)) {
              changed = true;
              continue;
            }
          }
          if (nudged) {
            recordDecision(m, {
              action: "self_check",
              targetWorkerId: w.id,
              summary: "Self-check after follow-up for " + w.title + ": " + sc.status + " (" + sc.passed + " pass, " + sc.failed + " fail)",
              reason: "Proceeding to review",
            });
          }
        }
        const donePr = detectedWorkerPr(m, w, w.output, r.result);
        if (donePr) { w.prUrl = donePr; if (!isSubMission(m) && !(m.rollupParent && !w.integrator)) m.prUrl = donePr; }
        if (!w._diffReadAtDone && m.adapterMode === "local" && w.runId && typeof adapter.getRunDiff === "function") {
          try {
            const diffRes = await adapter.getRunDiff(w.runId);
            if (diffRes?.diffSummary) {
              w.diffSummary = diffRes.diffSummary;
              if (Array.isArray(diffRes.diffSummary.changedFiles) && diffRes.diffSummary.changedFiles.length) {
                detectFileLockConflicts(m, w, diffRes.diffSummary.changedFiles);
              }
            }
            if (diffRes?.branch) w.branch = diffRes.branch;
            const diffPr = diffRes?.prUrl ? detectedWorkerPr(m, w, diffRes.prUrl) : null;
            if (diffPr) { w.prUrl = diffPr; if (!isSubMission(m) && !(m.rollupParent && !w.integrator)) m.prUrl = diffPr; }
          } catch {}
        }
        if (isReviewWorker(w) && checkSuggestions?.recordReview) {
          try {
            const parent = w.parentWorkerId ? (m.workers || []).find((x) => x.id === w.parentWorkerId) : null;
            const coders = parent ? [parent] : (m.workers || []).filter((x) => isCodeWorker(x));
            checkSuggestions.recordReview({ mission: m, reviewer: w, coders });
          } catch {}
        }
        if (w.issueId && m.adapterMode !== "demo") closeAdapterIssue(m.adapterMode, w.issueId, "done").catch(() => {});
        m._needsDecision = true;
        changed = true;
      } else if (FAIL_WORKER.has(r.status)) {
        w.status = r.status === "cancelled" ? "cancelled" : "failed";
        w.finishedAt = nowIso();
        w.error = String(r.error || r.status || "failed").slice(0, 300);
        w.output = await readRunOutput(r, w);
        const follow = w._selfCheckFollowUp;
        if (follow && !follow.completed && follow.iteration === (w.iteration || 1)) {
          w.output = mergeSelfCheckOutput(follow.previousOutput, w.output);
          follow.completed = true;
          delete follow.previousOutput;
        }
        if (w.issueId && m.adapterMode !== "demo") closeAdapterIssue(m.adapterMode, w.issueId, "cancelled").catch(() => {});
        m._needsDecision = true;
        changed = true;
      }
    }

    if (await applyStuckWatchdog(m)) changed = true;
    settleIntegrators(m);

    // Check in-flight supervisor turn
    if (m.supervisorRun && m.supervisorRun.mode !== "api" && ACTIVE_WORKER.has(m.supervisorRun.status)) {
      const sr = findRun(m.supervisorRun);
      if (sr) {
        if (!m.supervisorRun.runId) m.supervisorRun.runId = sr.id;
        if (!m.supervisorRun.issueId && sr.issueId) m.supervisorRun.issueId = sr.issueId;
        if (!m.supervisorRun.issueId && sr.issueId) m.supervisorIssueIds = pushUnique(m.supervisorIssueIds, sr.issueId);
        if (DONE_WORKER.has(sr.status)) {
          m.supervisorRun.status = "succeeded";
          const out = await readRunOutput(sr, m.supervisorRun);
          await handleSupervisorOutput(m, out);
          changed = true;
        } else if (FAIL_WORKER.has(sr.status)) {
          m.supervisorRun.status = "failed";
          recordDecision(m, { action: "error", summary: "Supervisor turn failed: " + String(sr.error || sr.status) });
          const hasActive = (m.workers || []).some((w) => ACTIVE_WORKER.has(w.status));
          if (!hasActive && policyOf(m) !== "full_auto") {
            escalateToHuman(m, "Supervisor turn failed: " + String(sr.error || sr.status).slice(0, 160) + ". Approve to retry, or nudge with guidance.", "Supervisor error");
          } else {
            m._needsDecision = true;
          }
          changed = true;
        }
      }
    }

    const before = Number(m.tokens || 0);
    syncUsage(m);
    recomputeTotals(m);
    refreshLatestCycleMetric(m);
    if (Number(m.tokens || 0) !== before) changed = true;

    if (checkBudget(m)) return;
    if (m.status === "running" && settleReview(m)) return;

    // Event-driven supervisor wake: never burn cycles while workers are healthy and active.
    // Supervisor wakes only on cycle 0, worker completion/failure/stall (via applyStuckWatchdog),
    // human nudge/approval, or mailbox activity.
    if (m.status === "running" && m.rollupParent) {
      try { maybeStartIntegration(m); } catch (e) { recordDecision(m, { action: "error", summary: "Integrator spawn failed: " + String(e.message || e).slice(0, 200) }); }
    }

    const supBusy = m._supervisorApiInFlight || (m.supervisorRun && ACTIVE_WORKER.has(m.supervisorRun.status));
    if (m.status === "running" && !supBusy && (m.cycle === 0 || m._needsDecision || (m.pendingNudges || []).length)) {
      if (missionPrUrl(m)) await refreshPrCheck(m);
      updateRepetition(m);
      if (await maybeCompleteFromPr(m)) return;
      if (m.status !== "running") return;
      if (maybeEscalateRepetition(m)) return;
      await dispatchSupervisorTurn(m);
      return;
    }

    if (changed) {
      recomputeTotals(m);
      save();
      broadcast(m);
    }
  }

  async function respawnStuckWorker(m, w, reason) {
    if (m.adapterMode !== "demo") {
      if (w.runId) await cancelAdapterRun(m.adapterMode, w.runId).catch(() => {});
      if (w.issueId) {
        w.issueIds = pushUnique(w.issueIds, w.issueId);
        await closeAdapterIssue(m.adapterMode, w.issueId, "cancelled").catch(() => {});
      }
    }
    w.respawnCount = (w.respawnCount || 0) + 1;
    w.iteration = (w.iteration || 1) + 1;
    w.nudgeCount = 0;
    w._errorRepeatCount = 0;
    w._stuckByWatchdog = false;
    // Clear worktreePath & branch so dispatchLiveWorker allocates a fresh clean worktree
    w.worktreePath = null;
    w.branch = null;
    w.runId = null;
    w.status = "running";
    w.error = null;
    w.finishedAt = null;
    w.lastActivityAt = nowIso();
    const note = "[Watchdog respawn #" + w.respawnCount + " into fresh clean worktree after repeated stalls. Continue from current Blackboard and avoid repeating the stalled step.]";
    if (!String(w.prompt || "").includes("[Watchdog respawn #")) {
      w.prompt = (note + "\n\n" + String(w.prompt || m.goal)).slice(0, MISSION_GOAL_LIMIT + 2000);
    }
    recordDecision(m, {
      action: "watchdog_respawn",
      targetWorkerId: w.id,
      summary: "Watchdog killed & respawned " + w.title + " into fresh worktree (respawn #" + w.respawnCount + "/" + MAX_WORKER_RESPAWNS + ")",
      reason: reason || "Worker remained stuck after " + MAX_WATCHDOG_NUDGES + " auto-nudges",
    });
    if (m.adapterMode === "demo") {
      w._simStartedAt = Date.now();
      w._willStall = false;
      w.output = (w.output ? w.output + "\n" : "") + note;
    } else {
      dispatchLiveWorker(m, w).catch((e) => {
        w.status = "failed";
        w.error = String(e.message || e).slice(0, 300);
        w.finishedAt = nowIso();
        m._needsDecision = true;
        save();
        broadcast(m);
      });
    }
    if (memory.telegram && typeof memory.telegram.onMissionWatchdog === "function") {
      Promise.resolve(memory.telegram.onMissionWatchdog(present(m), { kind: "respawn", worker: w, reason })).catch(() => {});
    }
  }

  // Heartbeat stuck-worker watchdog:
  // Strikes 1-2: auto-nudge/steer the worker and wake Supervisor.
  // After 2 failed stuck recoveries: kill the stuck run and respawn into a fresh clean worktree (bounded).
  // Workers already marked stuck stay on this path; they are not skipped.
  async function applyStuckWatchdog(m) {
    const timeoutMs = Math.max(5, Number(m.stuckTimeoutSec) || DEFAULT_STUCK_TIMEOUT_SEC) * 1000;
    let flagged = false;
    for (const w of m.workers || []) {
      if (m.adapterMode === "demo" && w._willStall) continue;
      const decision = decideWatchdogAction(w, {
        now: Date.now(),
        timeoutMs,
        maxNudges: MAX_WATCHDOG_NUDGES,
        maxRespawns: MAX_WORKER_RESPAWNS,
      });
      if (decision.action === "skip" || decision.action === "wait") continue;

      const reason = decision.errorLoop
        ? "Repeated error loop (" + String(w._lastErrorSig || "error").slice(0, 100) + ")"
        : "No heartbeat for " + heartbeatAgeSec(w) + "s (limit " + Math.round(timeoutMs / 1000) + "s)";

      w.stuckCount = (w.stuckCount || 0) + 1;
      w.lastWatchdogAt = nowIso();
      w._errorRepeatCount = 0;

      if (decision.action === "nudge") {
        w.nudgeCount = (w.nudgeCount || 0) + 1;
        w.status = "stuck";
        w._stuckByWatchdog = true;
        const nudgeMsg = "Watchdog auto-nudge (" + w.nudgeCount + "/" + MAX_WATCHDOG_NUDGES + "): " + reason
          + ". Summarize your current state, unblock or change approach, and report progress immediately.";
        recordDecision(m, {
          action: "watchdog_nudge",
          targetWorkerId: w.id,
          summary: "Watchdog auto-nudged " + w.title + " (strike " + w.nudgeCount + "/" + MAX_WATCHDOG_NUDGES + "): " + reason,
          reason,
        });
        await steerWorker(m, w.id, nudgeMsg, "Watchdog auto-nudge #" + w.nudgeCount);
        m._needsDecision = true;
        if (memory.telegram && typeof memory.telegram.onMissionWatchdog === "function") {
          Promise.resolve(memory.telegram.onMissionWatchdog(present(m), { kind: "nudge", worker: w, reason })).catch(() => {});
        }
        flagged = true;
      } else if (decision.action === "respawn") {
        await respawnStuckWorker(m, w, reason);
        m._needsDecision = true;
        flagged = true;
      } else {
        w.status = "failed";
        w.finishedAt = nowIso();
        w.error = "Watchdog: exceeded max respawns (" + MAX_WORKER_RESPAWNS + ") after repeated stalls";
        recordDecision(m, {
          action: "watchdog_failed",
          targetWorkerId: w.id,
          summary: "Watchdog stopped " + w.title + " after " + MAX_WORKER_RESPAWNS + " failed respawns",
          reason,
        });
        m._needsDecision = true;
        flagged = true;
      }
    }
    return flagged;
  }

  async function handleSupervisorOutput(m, out) {
    if (m.status === "running" && settleReview(m)) return;
    const text = String(out || "").trim();
    if (text) m.lastSupervisorOutput = text.slice(-4000);
    const decision = parseJsonDecision(text);
    const actions = Array.isArray(decision?.actions) ? decision.actions : [];
    if (isAutoReview(m) && actions.some((a) => String(a?.type || "").toLowerCase() === "complete")) {
      const rest = actions.filter((a) => String(a?.type || "").toLowerCase() !== "complete");
      if (rest.length) {
        // Drop only the premature complete; still run spawn or retry from the same decision.
        decision.actions = rest;
      } else {
        // Only the reviewer can provide the verdict; never publish a supervisor substitute.
        if ((m.workers || []).some(isActiveWorker)) {
          recordDecision(m, { action: "observe", summary: "Reviewer is still running; waiting for its report" });
        } else {
          settleReview(m, true, "Supervisor tried to complete the review without a reviewer verdict.");
        }
        recordCycleMetric(m, { cycle: m.cycle || 1, actionCount: actions.length, summary: decision.summary || "" });
        return;
      }
    }
    if (decision && actions.length) {
      m._jsonRetries = 0;
      m._jsonReminder = false;
      m._gateFeedback = null;
      if (decision.summary) m.lastSupervisorOutput = text.slice(-4000);
      await executeActions(m, decision);
      recordCycleMetric(m, { cycle: m.cycle || 1, actionCount: actions.length, summary: decision.summary || (actions.length + " action(s)") });
      return;
    }
    const hasActiveWorkers = (m.workers || []).some((w) => ACTIVE_WORKER.has(w.status));
    if (decision && decision.summary) {
      recordDecision(m, { action: "observe", summary: decision.summary });
    } else {
      recordDecision(m, {
        action: "observe",
        summary: text ? text.slice(0, 220) : "Supervisor cycle finished without output",
        reason: text ? "Supervisor replied with prose instead of a JSON decision" : "",
      });
    }
    if (hasActiveWorkers) return; // event-driven: wakes when a worker finishes, fails, stalls, or receives a nudge/mailbox

    const policy = policyOf(m);
    if (policy === "full_auto" && (m._jsonRetries || 0) < 1 && m.cycle < m.maxCycles) {
      m._jsonRetries = (m._jsonRetries || 0) + 1;
      m._jsonReminder = true;
      m._needsDecision = true;
      recordDecision(m, { action: "retry_json", summary: "No JSON decision and no active workers; retrying supervisor once with a strict JSON reminder" });
      return;
    }
    m._jsonReminder = false;
    const answer = text || decision?.summary || "";
    if (answer) m.summary = answer.slice(0, 600);
    const question = answer
      ? "Supervisor finished without spawning workers and replied:\n" + answer.slice(0, 1200) + "\n\nApprove to complete, or Nudge to continue."
      : "Supervisor finished without a JSON decision and without output. Approve to complete, or Nudge to continue.";
    escalateToHuman(m, question, answer ? "Supervisor returned a text answer instead of actions" : "No actionable supervisor decision");
    if (m.escalation) {
      m.escalation.kind = "supervisor_output";
      m.escalation.output = answer.slice(0, 4000) || null;
    }
  }

  async function tick() {
    // Interval and the 25ms kick share one guard. A tick already in flight is skipped.
    return missionTickGuard.run(async () => {
      const list = load();
      let anyRunning = false;
      for (const m of list) {
        if (m.status !== "running") continue;
        anyRunning = true;
        if (m.adapterMode === "demo") await tickDemoMission(m);
        else await observeLiveMission(m);
      }
      if (!anyRunning) stopTimerIfIdle();
    });
  }

  // ---------- Public API ----------
  function archivedCount() {
    return loadArchive().length;
  }

  function matchesQuery(m, q) {
    if (!q) return true;
    const hay = [m.id, m.title, m.goal, m.summary, m.repoPath, m.prUrl, m.domain].filter(Boolean).join(" ").toLowerCase();
    return hay.includes(q);
  }

  function list(opts = {}) {
    const { hot, matched, archivedOnly } = matchedMissions(opts);
    const { page, total, limit, offset } = pageOf(matched, opts);
    const hotIds = new Set(hot);
    const ids = [];
    for (const m of page) {
      if (!hotIds.has(m)) continue;
      for (const w of m.workers || []) if (w.runId) ids.push(w.runId);
    }
    const previews = liveRunPreviews(ids);
    const projMap = projectMap();
    const missions = page.map((m) => present(m, hotIds.has(m) ? previews : undefined, projMap));
    if (opts.withMeta) return { missions, total, limit, offset, activeCount: activeCountOf(matched, archivedOnly) };
    return missions;
  }

  // Lightweight list projection: what list rows, project rows, the command
  // palette, analytics and clone/follow-up forms read. No blackboard, worker
  // outputs or log tails, decisions, mailbox, supervisor output or metrics.
  function summarize(view) {
    const workers = (view.workers || []).map((w) => ({
      id: w.id,
      runId: w.runId || null,
      status: w.status,
      role: w.role,
      agentName: w.agentName,
      topologyNodeId: w.topologyNodeId || null,
      branch: w.branch || null,
      prUrl: w.prUrl || null,
      startedAt: w.startedAt || null,
      finishedAt: w.finishedAt || null,
    }));
    const out = {};
    for (const k of SUMMARY_FIELDS) if (view[k] !== undefined) out[k] = view[k];
    out.workers = workers;
    out.workerCount = workers.length;
    out.summaryView = true;
    return out;
  }

  function presentSummary(m, projMap) {
    const view = decorateMission(m);
    const topo = lookupTopology(m.topologyId);
    view.supervisorNodeId = supervisorNodeFor(m, topologies);
    view.topologyName = topo?.name || null;
    attachProjects(view, m, projMap);
    return summarize(filterDisplayedPrs(m, view, projMap));
  }

  function matchedMissions(opts) {
    const archivedOnly = Boolean(opts?.archivedOnly);
    const q = String(opts?.q || "").trim().toLowerCase();
    const hot = (archivedOnly ? [] : load()).filter((m) => matchesQuery(m, q));
    const arch = loadArchive().filter((m) => matchesQuery(m, q));
    return { hot, matched: archivedOnly ? arch : [...hot, ...arch], archivedOnly };
  }

  function pageOf(matched, opts) {
    const offset = Math.max(0, Math.floor(Number(opts?.offset) || 0));
    if (opts?.limit == null || opts.limit === "") {
      const page = matched.slice(offset);
      return { page, total: matched.length, limit: page.length, offset };
    }
    const limit = Math.min(MISSION_PAGE_MAX, Math.max(1, Math.floor(Number(opts.limit)) || MISSION_PAGE_DEFAULT));
    return { page: matched.slice(offset, offset + limit), total: matched.length, limit, offset };
  }

  function activeCountOf(matched, archivedOnly) {
    if (archivedOnly) return 0;
    return matched.filter((m) => m.status === "running" || m.status === "waiting_human").length;
  }

  function listSummary(opts = {}) {
    const { matched, archivedOnly } = matchedMissions(opts);
    const { page, total, limit, offset } = pageOf(matched, opts);
    const projMap = projectMap();
    const missions = page.map((m) => presentSummary(m, projMap));
    if (opts.withMeta) return { missions, total, limit, offset, activeCount: activeCountOf(matched, archivedOnly) };
    return missions;
  }

  // Raw mission fields for project overview and analytics. No decoration, live
  // previews or memory badges. projectIds are inferred the same way as in list().
  function listProjectStats() {
    const projMap = projectMap();
    return [...load(), ...loadArchive()].map((m) => {
      const view = {
        id: m.id,
        title: m.title,
        status: m.status,
        reviewOnly: m.reviewOnly === true,
        projectIds: Array.isArray(m.projectIds) ? m.projectIds.map(String) : [],
        createdAt: m.createdAt || null,
        startedAt: m.startedAt || null,
        finishedAt: m.finishedAt || null,
        updatedAt: m.updatedAt || null,
        tokens: m.tokens,
        costUsd: m.costUsd,
        cycleMetrics: Array.isArray(m.cycleMetrics) ? m.cycleMetrics : [],
        prUrl: m.prUrl || null,
        workers: (m.workers || []).map((w) => ({ branch: w.branch || null, prUrl: w.prUrl || null, role: w.role || null })),
        integration: m.integration?.branch ? { branch: m.integration.branch, prUrl: m.integration.prUrl || null } : null,
      };
      attachProjects(view, m, projMap);
      return view;
    });
  }

  // Summary of an already presented (full) mission, e.g. for WS broadcasts.
  function toSummary(view) {
    return view ? summarize(view) : view;
  }

  function get(id) {
    const hit = findRawWithSource(id);
    if (!hit) { const e = new Error("mission not found"); e.status = 404; throw e; }
    return present(hit.mission);
  }


  // Follow-up & pipeline multi-source inputs: upstream artifacts are passed BY REFERENCE
  // (id, title, type, size, summary). Run tokens grant read access to all listed artifactIds.
  function buildMissionInputs(m, payload, all) {
    const engineRef = { get: (id) => { const h = findRawWithSource(id); if (!h) { const e = new Error("mission not found"); e.status = 404; throw e; } return present(h.mission); } };
    if (Array.isArray(payload.inputSources) && payload.inputSources.length) {
      const artifacts = [];
      const seenArt = new Set();
      const sources = [];
      const items = [];
      const excerpts = [];
      for (const src of payload.inputSources.slice(0, 12)) {
        const srcMissionId = String(src?.missionId || "").trim();
        if (!srcMissionId) continue;
        const hit = findRawWithSource(srcMissionId);
        const srcMission = hit?.mission || all.find((x) => x.id === srcMissionId);
        if (!srcMission) continue;
        const available = missionArtifacts(engineRef, srcMission.id);
        let ids;
        if (Array.isArray(src.artifactIds) && src.artifactIds.length) {
          ids = src.artifactIds.map((x) => String(x).slice(0, 120));
        } else if (src.select === "all") {
          ids = available.map((a) => a.id);
        } else if (src.select === "files") {
          ids = available.filter((a) => a.type !== "report").map((a) => a.id);
        } else {
          ids = [reportArtifactId(srcMission.id)];
        }
        const srcLabel = String(src.label || srcMission.title || srcMission.id).slice(0, 100);
        const picked = [];
        for (const id of [...new Set(ids)].slice(0, 20)) {
          const found = available.find((a) => a.id === id);
          if (!found || seenArt.has(found.id)) continue;
          seenArt.add(found.id);
          const entry = { id: found.id, title: found.title, name: found.name, type: found.type, kind: found.kind, size: found.size, summary: found.summary || "", missionId: found.missionId, sourceLabel: srcLabel };
          artifacts.push(entry);
          picked.push(found.id);
        }
        if (Array.isArray(src.items)) {
          for (const it of src.items) {
            const clean = String(it || "").replace(/\s+/g, " ").trim().slice(0, 300);
            if (clean && items.length < 60) items.push(clean);
          }
        }
        if (picked.includes(reportArtifactId(srcMission.id))) {
          const r = missionResultOf(srcMission);
          if (r?.text) excerpts.push("[" + srcLabel + "] " + String(r.text).slice(0, 500));
        }
        sources.push({ missionId: srcMission.id, label: srcLabel, artifactIds: picked });
      }
      if (Array.isArray(payload.inputItems)) {
        for (const it of payload.inputItems) {
          const clean = String(it || "").replace(/\s+/g, " ").trim().slice(0, 300);
          if (clean && items.length < 60) items.push(clean);
        }
      }
      if (!artifacts.length && !items.length) return null;
      return {
        parentMissionId: sources[0]?.missionId || m.parentMissionId || null,
        parentTitle: sources.length === 1 ? sources[0].label : (sources.length + " upstream steps"),
        sources,
        artifactIds: artifacts.map((a) => a.id),
        artifacts,
        items,
        excerpt: excerpts.join("\n\n").slice(0, 1200),
        at: nowIso(),
      };
    }

    const parentHit = findRawWithSource(m.parentMissionId);
    const parent = parentHit?.mission || all.find((x) => x.id === m.parentMissionId);
    if (!parent) {
      if (m.followUp) { const e = new Error("parent mission not found"); e.status = 400; throw e; }
      return null;
    }
    if (!m.followUp) return null;
    const available = missionArtifacts(engineRef, parent.id);
    let ids;
    if (Array.isArray(payload.inputArtifactIds)) ids = payload.inputArtifactIds.map((x) => String(x).slice(0, 120));
    else ids = [reportArtifactId(parent.id)];
    const artifacts = [];
    for (const id of [...new Set(ids)].slice(0, 40)) {
      const found = available.find((a) => a.id === id);
      if (!found) { const e = new Error("input artifact " + id + " does not belong to the parent mission"); e.status = 400; throw e; }
      artifacts.push({ id: found.id, title: found.title, name: found.name, type: found.type, kind: found.kind, size: found.size, summary: found.summary || "", missionId: found.missionId });
    }
    const items = Array.isArray(payload.inputItems)
      ? payload.inputItems.map((x) => String(x || "").replace(/\s+/g, " ").trim().slice(0, 300)).filter(Boolean).slice(0, 60)
      : [];
    let excerpt = "";
    const rep = artifacts.find((a) => a.id === reportArtifactId(parent.id));
    if (rep) {
      const r = missionResultOf(parent);
      excerpt = r ? String(r.text).slice(0, 1000) : "";
    }
    return { parentMissionId: parent.id, parentTitle: parent.title || parent.id, artifactIds: artifacts.map((a) => a.id), artifacts, items, excerpt, at: nowIso() };
  }

  function renderInputsBlock(m, actor) {
    const inp = m.inputs;
    if (!inp || (!inp.artifacts?.length && !inp.items?.length)) return "";
    const base = memoryApiBase();
    const token = mintMemoryReadToken({ missionId: m.id, role: actor?.role || null, kind: actor?.kind === "supervisor" ? "supervisor" : "worker" });
    const auth = ' -H "Authorization: Bearer ' + token + '"';
    const header = Array.isArray(inp.sources) && inp.sources.length > 1
      ? "INPUTS FROM UPSTREAM PIPELINE STEPS (" + inp.sources.map((x) => x.label || x.missionId).join(", ") + ") — artifacts by reference:"
      : "INPUT FROM PARENT MISSION " + JSON.stringify(inp.parentTitle || inp.parentMissionId) + " (" + inp.parentMissionId + ") — artifacts by reference:";
    const lines = [header];
    for (const a of inp.artifacts || []) {
      lines.push("- " + a.id + " | " + a.type + (a.kind && a.kind !== a.type ? "/" + a.kind : "") + " | " + (a.title || a.name) + " | " + formatBytes(a.size) + (a.summary ? " | " + a.summary : ""));
    }
    if (inp.items?.length) {
      lines.push("SELECTED ITEMS FROM THE PARENT REPORT (the owner chose these):");
      for (const it of inp.items) lines.push("- " + it);
    }
    if (inp.excerpt) lines.push("PARENT REPORT EXCERPT (truncated; fetch the full report by id):", inp.excerpt);
    lines.push(
      "Fetch full content on demand with this mission's run token:",
      "- curl -sS" + auth + ' "' + base + '/api/artifacts/<artifactId>" (JSON: metadata + text for md/csv/txt/json)',
      "- curl -sS" + auth + ' -o <file> "' + base + '/api/artifacts/<artifactId>/download" (raw bytes, e.g. xlsx/pdf/png)',
    );
    return lines.join("\n");
  }

  function formatBytes(n) {
    const v = Number(n || 0);
    if (v < 1024) return v + " B";
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
    return (v / 1024 / 1024).toFixed(1) + " MB";
  }

  function renderArtifactApiBlock(m, actor) {
    if (!m?.id) return "";
    const base = memoryApiBase();
    const token = mintMemoryReadToken({ missionId: m.id, role: actor?.role || null, kind: actor?.kind === "supervisor" ? "supervisor" : "worker" });
    const auth = ' -H "Authorization: Bearer ' + token + '"';
    return [
      "ARTIFACTS API (save deliverables such as reports, xlsx, csv, pdf, png, json as mission artifacts):",
      "- upload: curl -sS" + auth + ' -F "file=@<path>" -F "title=<title>" -F "summary=<1-2 lines>" -F "type=file|report" "' + base + "/api/missions/" + m.id + '/artifacts"',
      '  or JSON: { "name": "<file>", "contentBase64": "..." | "content": "<text>", "title", "summary", "type": "file|report" }',
      "- list:   curl -sS" + auth + ' "' + base + "/api/missions/" + m.id + '/artifacts"',
      "- The token is scoped to this mission (memory reads + this mission's artifacts). Do not print or commit it.",
    ].join("\n");
  }

  function create(payload = {}) {
    const goal = String(payload.goal || "").trim();
    if (!goal) { const e = new Error("goal is required"); e.status = 400; throw e; }
    if (goal.length > MISSION_GOAL_LIMIT) {
      const e = new Error("goal is too long (" + goal.length + " characters, limit " + MISSION_GOAL_LIMIT + ")");
      e.status = 400;
      throw e;
    }
    const title = String(payload.title || goal.split(/\r?\n/)[0] || "Supervisor Mission").trim().slice(0, 100);
    let adapterMode = payload.adapterMode || null;
    if (!adapterMode) {
      try { adapterMode = getActiveAdapter()?.id; } catch { adapterMode = "demo"; }
    }
    adapterMode = adapterMode || "demo";
    const agents = memory.state?.agents || [];
    const supAgent = matchAgent(agents, payload.supervisorAgentId, "architect|lead|supervisor|planner");
    const topologyId = payload.topologyId ? String(payload.topologyId).slice(0, 80) : null;
    const projectIds = Array.isArray(payload.projectIds) ? [...new Set(payload.projectIds.filter(Boolean).map((x) => String(x).slice(0, 80)))] : [];
    let projectScopeId = payload.projectScopeId ? String(payload.projectScopeId).slice(0, 80) : null;
    let defaultProjectRepo = null;
    let proj = null;
    if (projectIds.length && projectsRef) {
      try {
        proj = projectsRef.get(projectIds[0]);
        if (!projectScopeId) projectScopeId = proj?.memoryScopeId || null;
        if (Array.isArray(proj?.repos) && proj.repos.length) {
          defaultProjectRepo = proj.repos.find((r) => r.isDefault) || proj.repos[0] || null;
        }
      } catch {}
    }
    if (topologyId && topologies) {
      try { topologies.get(topologyId); }
      catch { const e = new Error("unknown topology"); e.status = 400; throw e; }
    }
    if (projectScopeId && memoryScopes) {
      let scope;
      try { scope = memoryScopes.get(projectScopeId); }
      catch { const e = new Error("unknown project scope"); e.status = 400; throw e; }
      if (scope.scopeType !== "project") { const e = new Error("projectScopeId must be a project scope"); e.status = 400; throw e; }
    }

    const launchRules = proj?.rules && projectRulesActive(proj.rules) ? proj.rules : null;
    const launchClis = [];
    if (payload.cli != null && String(payload.cli).trim()) launchClis.push(payload.cli);
    if (supAgent?.cli) launchClis.push(supAgent.cli);
    const workerIds = new Set(Array.isArray(payload.workerAgentIds) ? payload.workerAgentIds.map(String) : []);
    for (const agent of agents) {
      if (workerIds.has(String(agent.id)) && agent.cli) launchClis.push(agent.cli);
    }
    throwLaunchViolation(projectLaunchViolation(launchRules, {
      targetNode: normalizeTargetNode(payload.targetNode),
      clis: launchClis,
    }));

    const m = {
      id: uid("msn"),
      title,
      goal,
      status: "running",
      adapterMode,
      supervisorAgentId: supAgent?.id || payload.supervisorAgentId || null,
      supervisorAgentName: supAgent?.name || "Supervisor",
      workerAgentIds: Array.isArray(payload.workerAgentIds) ? payload.workerAgentIds.filter(Boolean).map(String) : [],
      topologyId,
      supervisorNodeId: (() => {
        const topo = topologyId ? lookupTopology(topologyId) : null;
        return topo ? resolveHeadNode(topo)?.id || null : null;
      })(),
      projectScopeId,
      projectIds,
      budgetCapUsd: resolveMissionBudget(payload.budgetCapUsd, proj?.rules),
      maxTokens: payload.maxTokens != null && payload.maxTokens !== "" && Number(payload.maxTokens) > 0 ? Math.round(clamp(payload.maxTokens, 1000, 1e9, 0)) : null,
      supervisorMode: normalizeSupervisorMode(payload.supervisorMode),
      supervisorIssueIds: [],
      maxCycles: Math.round(clamp(payload.maxCycles, 1, 50, 8)),
      maxWorkers: Math.round(clamp(payload.maxWorkers, 1, 12, 5)),
      autonomyPolicy: normalizePolicy(payload.autonomyPolicy, payload.autonomyPolicy ? undefined : payload.requireHumanApproval),
      requireHumanApproval: false,
      stuckTimeoutSec: Math.round(clamp(payload.stuckTimeoutSec, 5, 86400, DEFAULT_STUCK_TIMEOUT_SEC)),
      cycle: 0,
      costUsd: 0,
      tokens: 0,
      cachedTokens: 0,
      prUrl: null,
      fileLockConflicts: [],
      resumedCount: 0,
      resumedAt: null,
      baseRef: payload.baseRef ? String(payload.baseRef).trim().slice(0, 120) : (defaultProjectRepo?.baseBranch ? String(defaultProjectRepo.baseBranch).trim().slice(0, 120) : null),
      createdAt: nowIso(),
      startedAt: nowIso(),
      finishedAt: null,
      error: null,
      summary: "",
      workers: [],
      decisions: [],
      escalation: null,
      blackboard: emptyBlackboard(),
      archived: false,
      parentMissionId: payload.parentMissionId ? String(payload.parentMissionId).slice(0, 80) : null,
      pipelineRunId: payload.pipelineRunId ? String(payload.pipelineRunId).slice(0, 80) : null,
      pipelineStepId: payload.pipelineStepId ? String(payload.pipelineStepId).slice(0, 80) : null,
      triggerId: payload.triggerId ? String(payload.triggerId).slice(0, 80) : null,
      triggerRunId: payload.triggerRunId ? String(payload.triggerRunId).slice(0, 80) : null,
      triggerChainDepth: Number(payload.triggerChainDepth || 0) || 0,
      triggerChainIds: Array.isArray(payload.triggerChainIds) ? payload.triggerChainIds.map((x) => String(x).slice(0, 80)).slice(0, 20) : [],
      reviewOnly: payload.reviewOnly === true,
      followUp: Boolean(payload.parentMissionId) && (payload.followUp === true || Array.isArray(payload.inputArtifactIds) || Array.isArray(payload.inputItems)),
      subMission: Boolean(payload.parentMissionId) && payload.subMission === true,
      inputs: null,
      domain: payload.domain ? String(payload.domain).trim().slice(0, 60) : null,
      childMissionIds: [],
      requireIntegrationGate: payload.requireIntegrationGate !== false,
      repoPath: payload.repoPath ? String(payload.repoPath).trim().slice(0, 500) : (defaultProjectRepo?.path ? String(defaultProjectRepo.path).trim().slice(0, 500) : null),
      targetNode: normalizeTargetNode(payload.targetNode),
      buildCmd: payload.buildCmd ? String(payload.buildCmd).trim().slice(0, 300) : null,
      integrationGate: emptyIntegrationGate(payload.baseRef || "HEAD"),
      cycleMetrics: [],
      mailbox: [],
      lastSupervisorOutput: "",
      pendingNudges: [],
      supervisorRun: null,
      _cycleStartedAt: Date.now(),
      _needsDecision: true,
      _lastDecisionAt: 0,
      _supervisorCostUsd: 0,
      _supervisorTokens: 0,
      _humanApproved: false,
      _jsonRetries: 0,
      _jsonReminder: false,
    };
    // co_pilot always gates completion; full_auto never waits for a human gate; guardrailed honors an explicit flag.
    if (m.autonomyPolicy === "co_pilot") m.requireHumanApproval = true;
    else if (m.autonomyPolicy === "full_auto") m.requireHumanApproval = false;
    else m.requireHumanApproval = payload.requireHumanApproval === true;

    const all = load();
    if (m.parentMissionId || (Array.isArray(payload.inputSources) && payload.inputSources.length)) {
      try { m.inputs = buildMissionInputs(m, payload, all); } catch (e) { if (m.followUp) throw e; }
    }
    if (m.parentMissionId) {
      const parentHit = findRawWithSource(m.parentMissionId);
      const parent = parentHit?.mission || all.find((x) => x.id === m.parentMissionId);
      if (parent) {
        parent.childMissionIds = Array.isArray(parent.childMissionIds) ? parent.childMissionIds : [];
        if (!parent.childMissionIds.includes(m.id)) {
          parent.childMissionIds.push(m.id);
          if (parentHit?.archived) writeArchive(loadArchive());
        }
      }
    }
    all.unshift(m);
    save();
    broadcast(m);
    ensureTimer();
    // Kick off first cycle immediately on next tick
    setTimeout(() => { tick().catch(() => {}); }, 25);
    return present(m);
  }

  function approve(id, note = "", via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    if (m.status !== "waiting_human") { const e = new Error("mission is not waiting for approval"); e.status = 409; throw e; }
    m._humanApproved = true;
    if (m.escalation) {
      m.escalation.resolvedAt = nowIso();
      m.escalation.decision = "approved";
      m.escalation.note = String(note || "").slice(0, 300) || null;
    }
    recordDecision(m, {
      action: "human_approved",
      summary: "Human approved escalation (" + via + ")" + (note ? ": " + String(note).slice(0, 100) : ""),
      reason: "Approved via " + via,
    });
    const hasPendingWork = (m.workers || []).some((w) => ACTIVE_WORKER.has(w.status));
    const wasMaxCycles = m.escalation?.kind === "max_cycles" || m.cycle >= m.maxCycles;
    if (wasMaxCycles) {
      m.maxCycles = Math.min(100, Math.max(m.cycle || 0, m.maxCycles || 0) + 10);
      recordDecision(m, {
        action: "extend_cycles",
        summary: "Extended max cycles to " + m.maxCycles + " (+10) after human approval",
        reason: "Approved via " + via,
      });
    }
    const rollupBlock = m.rollupParent ? rollupCompletionBlock(m) : null;
    if (rollupBlock && (m._pendingCompleteSummary || ["no_progress", "supervisor_output"].includes(m.escalation?.kind))) {
      m._pendingCompleteSummary = null;
      m._repetition = null;
      m._repetitionEscalatedSig = null;
      m.status = "running";
      recordDecision(m, {
        action: "complete_blocked",
        summary: "Approval kept the parent running: " + oneLine(rollupBlock, 220),
        reason: rollupBlock,
      });
      if (note) m.pendingNudges.push({ message: "Human approved with note: " + String(note), via, at: nowIso() });
      try {
        maybeStartIntegration(m);
        settleIntegrators(m);
      } catch (e) {
        recordDecision(m, { action: "error", summary: "Integrator spawn failed: " + String(e.message || e).slice(0, 200) });
      }
      // The Approve button sends no note; still wake the supervisor unless the integrator just started.
      m._needsDecision = Boolean(note) || !["running", "retrying", "verifying", "verified"].includes(m.integration?.status);
      save();
      broadcast(m);
      ensureTimer();
      setTimeout(() => refresh?.(true), 60);
      return present(m);
    }
    if (!wasMaxCycles && m.escalation?.kind === "supervisor_output" && !hasPendingWork) {
      finishMission(m, "done", { summary: m.lastSupervisorOutput || m.summary || "Human approved supervisor output." });
      return present(m);
    }
    if (!wasMaxCycles && m._pendingCompleteSummary && !hasPendingWork) {
      const summary = m._pendingCompleteSummary;
      m._pendingCompleteSummary = null;
      finishMission(m, "done", { summary });
      return present(m);
    }
    if (!wasMaxCycles && m.adapterMode === "demo" && !hasPendingWork && !rollupBlock) {
      finishMission(m, "done", { summary: "Human approved. Completed across " + (m.workers || []).length + " workers in " + m.cycle + " cycles." });
      return present(m);
    }
    m.status = "running";
    // If workers are actively running after a maxCycles approval and there is no extra note,
    // let them finish without immediately burning another supervisor cycle.
    m._needsDecision = !hasPendingWork || Boolean(note) || !wasMaxCycles;
    if (note) m.pendingNudges.push({ message: "Human approved with note: " + String(note), via, at: nowIso() });
    save();
    broadcast(m);
    ensureTimer();
    setTimeout(() => refresh?.(true), 60);
    return present(m);
  }

  function reject(id, reason = "", via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    if (m.status !== "waiting_human") { const e = new Error("mission is not waiting for approval"); e.status = 409; throw e; }
    if (m.escalation) {
      m.escalation.resolvedAt = nowIso();
      m.escalation.decision = "rejected";
      m.escalation.note = String(reason || "").slice(0, 300) || null;
    }
    recordDecision(m, {
      action: "human_rejected",
      summary: "Human rejected escalation (" + via + ")" + (reason ? ": " + String(reason).slice(0, 100) : ""),
      reason: reason || "Rejected via " + via,
    });
    finishMission(m, "stopped", { error: reason || "Rejected by human (" + via + ")" });
    return present(m);
  }

  function nudge(id, message, via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const text = String(message || "").trim();
    if (!text) { const e = new Error("message is required"); e.status = 400; throw e; }
    if (text.length > MISSION_NUDGE_LIMIT) {
      const e = new Error("nudge is too long (" + text.length + " characters, limit " + MISSION_NUDGE_LIMIT + ")");
      e.status = 400;
      throw e;
    }
    if (!ACTIVE_MISSION.has(m.status)) { const e = new Error("mission is not active"); e.status = 409; throw e; }
    m.pendingNudges = m.pendingNudges || [];
    m.pendingNudges.push({ message: text, via, at: nowIso() });
    if (m.rollupParent && m.integration && (["failed", "children_failed"].includes(m.integration.status) || (m.integration.status === "verifying" && !integrationVerifying.has(m.id))) && ACTIVE_MISSION.has(m.status)) {
      const feedback = "Owner nudge: " + text.slice(0, 800) + (m.integration.lastError ? "\n\nLast verification error:\n" + String(m.integration.lastError).slice(0, 1500) : "");
      if (m.integration.status === "children_failed") m._allowPartialRollup = true;
      m.integration = { ...m.integration, status: "retrying", attempts: 0 };
      try {
        if (spawnIntegrator(m, { feedback })) recordDecision(m, { action: "retry_integrator", summary: "Owner nudge restarted the integrator" });
        else m.integration.status = "failed";
      } catch (e) {
        m.integration.status = "failed";
        recordDecision(m, { action: "error", summary: "Integrator restart failed: " + String(e.message || e).slice(0, 200) });
      }
    }
    // Keep supervisor control after a human intervention, even after the nudge is delivered.
    if (isReportOnlyAudit(m)) m.auditNudged = true;
    recordDecision(m, {
      action: "nudge",
      summary: "Human nudge (" + via + "): " + text.slice(0, 140),
      reason: "Queued for supervisor next cycle",
    });
    if (m.cycle >= m.maxCycles) {
      m.maxCycles = Math.min(100, Math.max(m.cycle || 0, m.maxCycles || 0) + 10);
      recordDecision(m, {
        action: "extend_cycles",
        summary: "Extended max cycles to " + m.maxCycles + " (+10) on human nudge",
        reason: "Nudged via " + via,
      });
    }
    m._needsDecision = true;
    if (m.status === "waiting_human") {
      if (m.escalation && !m.escalation.resolvedAt) {
        m.escalation.resolvedAt = nowIso();
        m.escalation.decision = "nudged";
      }
      m.status = "running";
    }
    save();
    broadcast(m);
    if (m.status === "running") ensureTimer();
    setTimeout(() => { tick().catch(() => {}); }, 25);
    return present(m);
  }

  function updateBlackboard(id, patch = {}, via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const added = mergeBlackboard(m, patch || {}, via);
    if (!added && !bbList(patch?.lessons).length && !BLACKBOARD_KEYS.some((k) => bbList(patch?.[k]).length) && !bbList(patch?.note).length && !bbList(patch?.notes).length) {
      const e = new Error("blackboard update requires decisions, contracts, lockedFiles, findings or note");
      e.status = 400;
      throw e;
    }
    if (added) {
      recordDecision(m, {
        action: "update_blackboard",
        summary: "Blackboard updated by " + via + " (" + added + " new item" + (added === 1 ? "" : "s") + ")",
        reason: "Manual blackboard note",
      });
      if (patch?.lockedFiles || patch?.locked_files) scanAllWorkerLockConflicts(m);
    }
    save();
    broadcast(m);
    return present(m);
  }

  function findBlackboardEntry({ missionId, category, entryId, text } = {}) {
    const m = load().find((x) => x.id === missionId);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const bb = ensureBlackboard(m);
    if (category === "lessons" || String(entryId ?? "").startsWith("lessons:")) {
      const lessons = Array.isArray(bb.lessons) ? bb.lessons : [];
      const explicitLesson = String(text || "").trim();
      const rawId = String(entryId ?? "").replace(/^lessons:/, "");
      const found = explicitLesson
        ? lessons.find((l) => l.text === explicitLesson)
        : (entryId != null && rawId !== "" && /^\d+$/.test(rawId) ? lessons[Number(rawId)] : null);
      if (found) return { category: "lessons", text: found.text };
      if (explicitLesson) return { category: "lessons", text: explicitLesson };
      const e = new Error("blackboard entry not found"); e.status = 404; throw e;
    }
    const cats = category && BLACKBOARD_KEYS.includes(category) ? [category] : [...BLACKBOARD_KEYS];
    const explicit = String(text || "").trim();
    if (explicit) {
      const needle = explicit.toLowerCase();
      for (const k of cats) {
        const hit = bb[k].find((item) => bbItemText(item).toLowerCase() === needle);
        if (hit) return { category: k, text: bbItemText(hit) };
      }
      return { category: cats[0] || "findings", text: explicit.slice(0, 400) };
    }
    const id = entryId == null ? "" : String(entryId);
    const indexed = id.match(/^(decisions|contracts|lockedFiles|findings):(\d+)$/);
    if (indexed) {
      const item = bb[indexed[1]][Number(indexed[2])];
      if (!item) { const e = new Error("blackboard entry not found"); e.status = 404; throw e; }
      return { category: indexed[1], text: bbItemText(item) };
    }
    if (id !== "" && category && BLACKBOARD_KEYS.includes(category) && Number.isInteger(Number(id)) && bb[category][Number(id)]) {
      return { category, text: bbItemText(bb[category][Number(id)]) };
    }
    const e = new Error("blackboard entry not found");
    e.status = 404;
    throw e;
  }

  function notePromotion(missionId, { category, text, targetScopeId } = {}) {
    const m = load().find((x) => x.id === missionId);
    if (!m) return null;
    recordDecision(m, {
      action: "promote_memory",
      summary: "Promoted blackboard " + (category || "note") + " → " + (targetScopeId || "scope"),
      reason: String(text || "").slice(0, 180),
    });
    save();
    broadcast(m);
    return present(m);
  }

  function promoteBlackboardItem(opts = {}) {
    const found = findBlackboardEntry(opts);
    notePromotion(opts.missionId, { category: found.category, text: found.text, targetScopeId: opts.targetScopeId });
    return found;
  }

  function promptFor(id, actor = {}) {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const blob = String(actor.role || "") + " " + String(actor.label || "");
    const kind = actor.kind || (/supervisor|architect|planner/.test(blob) ? "supervisor" : "worker");
    if (kind === "supervisor") return buildSupervisorPrompt(m);
    return buildWorkerPrompt(m, {
      id: actor.workerId || "preview",
      role: actor.role || "worker",
      title: actor.label || actor.title || actor.role || "Worker",
      iteration: actor.iteration || 1,
      prompt: actor.prompt || m.goal,
      topologyNodeId: actor.nodeId || null,
    });
  }

  async function runGate(id, opts = {}) {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const gate = await executeGateCheck(m, opts);
    recordDecision(m, {
      action: "integration_gate",
      summary: "Integration Gate (" + gate.status + "): " + gate.summary,
      reason: gate.conflicts.map((c) => c.branch + ": " + (c.files || []).join(", ")).join(" | ") || gate.summary,
    });
    save();
    broadcast(m);
    return { ok: gate.status === "passed" || gate.status === "skipped", gate, mission: present(m) };
  }

  function postMailbox(id, payload = {}, via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const res = sendPeerMessage(m, payload, via);
    if (res.ok && m.status === "running") {
      m._needsDecision = true;
    }
    save();
    broadcast(m);
    return { ...res, mission: present(m) };
  }

  async function applyAction(id, action, actor) {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const act = action || {};
    const type = String(act.type || "").toLowerCase();
    let denied = false;
    if (type === "write_memory") {
      denied = Boolean(writeMemory(m, act, actor || actorFromAction(m, act)).denied);
    } else if (type === "send_peer_message") {
      denied = Boolean(sendPeerMessage(m, act, actor?.role || actor?.label || "supervisor").denied);
    } else {
      await executeActions(m, { summary: act.summary || "", actions: [act] });
    }
    save();
    broadcast(m);
    return { ok: !denied, denied, mission: present(m) };
  }

  function stop(id, via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    if (!ACTIVE_MISSION.has(m.status)) return present(m);
    recordDecision(m, {
      action: "stop",
      summary: "Mission stopped (" + via + ")",
      reason: "Manual stop requested",
    });
    finishMission(m, "stopped", { error: "Stopped by user (" + via + ")" });
    return present(m);
  }

  function resume(id, opts = {}, via = "ui") {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    if (!RESUMABLE_STATUS.has(m.status)) {
      const e = new Error("mission cannot be resumed from status " + m.status);
      e.status = 409;
      throw e;
    }
    const prevStatus = m.status;
    const prevError = m.error || "";

    // Adjust caps if previously budget_stopped so it doesn't immediately stop again
    if (opts.maxTokens !== undefined) {
      m.maxTokens = opts.maxTokens === null || opts.maxTokens === "" || Number(opts.maxTokens) <= 0
        ? null
        : Math.round(clamp(opts.maxTokens, 1000, 1e9, 0));
    } else if (prevStatus === "budget_stopped" && Number(m.maxTokens) > 0 && Number(m.tokens || 0) >= Number(m.maxTokens)) {
      m.maxTokens = null;
    }
    if (opts.budgetCapUsd !== undefined && Number(opts.budgetCapUsd) > 0) {
      m.budgetCapUsd = clamp(opts.budgetCapUsd, 0.1, 10000, m.budgetCapUsd || 15);
    } else if (prevStatus === "budget_stopped" && m.budgetCapUsd != null && m.budgetCapUsd !== "" && Number.isFinite(Number(m.budgetCapUsd)) && Number(m.costUsd || 0) >= Number(m.budgetCapUsd)) {
      m.budgetCapUsd = Math.round(Math.max(Number(m.budgetCapUsd) * 1.5, Number(m.costUsd) + 10) * 100) / 100;
    }
    if ((m.cycle || 0) >= (m.maxCycles || 8)) {
      m.maxCycles = Math.min(50, (m.cycle || 0) + 6);
    }

    const doneWorkers = (m.workers || []).filter((w) => DONE_WORKER.has(w.status));
    const doneSummary = doneWorkers.length
      ? "Already succeeded workers (DO NOT redo their work): " + doneWorkers.map((w) =>
          w.title + " (" + w.role + (w.branch ? ", branch " + w.branch : "") + (w.prUrl ? ", PR " + w.prUrl : "") + ")"
        ).join("; ") + "."
      : "No workers had completed yet.";
    const prContext = m.prUrl ? " Active PR: " + m.prUrl + "." : "";
    const repoContext = m.repoPath ? " Repo: " + m.repoPath + (m.integrationGate?.baseRef ? " (baseRef: " + m.integrationGate.baseRef + ")" : "") + "." : "";
    const extraNote = opts.note ? " User note: " + String(opts.note).trim().slice(0, 400) : "";

    m.status = "running";
    m.finishedAt = null;
    m.error = null;
    m.resumedCount = (m.resumedCount || 0) + 1;
    m.resumedAt = nowIso();
    m._needsDecision = true;
    m.pendingNudges = Array.isArray(m.pendingNudges) ? m.pendingNudges : [];
    m.pendingNudges.push({
      at: nowIso(),
      via,
      message: ("[RESUMED #" + m.resumedCount + " from " + prevStatus + (prevError ? ": " + prevError.slice(0, 120) : "") + "] "
        + doneSummary + repoContext + prContext + " Preserve the existing Blackboard and continue remaining work." + extraNote).slice(0, 1200),
    });

    recordDecision(m, {
      action: "resume",
      summary: "Resumed mission from " + prevStatus + " (" + via + ")" + (doneWorkers.length ? " · skipping " + doneWorkers.length + " done worker(s)" : ""),
      reason: prevError || "User requested resume",
    });
    save();
    broadcast(m);
    ensureTimer();
    setTimeout(() => { tick().catch(() => {}); }, 25);
    return present(m);
  }

  function pendingEscalations() {
    return load()
      .filter((m) => m.status === "waiting_human")
      .map((m) => ({
        missionId: m.id,
        title: m.title,
        goal: m.goal,
        supervisorAgentName: m.supervisorAgentName || "Supervisor",
        cycle: m.cycle,
        maxCycles: m.maxCycles,
        costUsd: m.costUsd,
        budgetCapUsd: m.budgetCapUsd,
        question: m.escalation?.question || "Waiting for human approval",
        reason: m.escalation?.reason || "",
        since: m.escalation?.requestedAt || m.startedAt,
      }));
  }

  function remove(id) {
    const all = load();
    const m = all.find((x) => x.id === id);
    if (m) {
      if (m.status === "running" || m.status === "waiting_human") {
        const e = new Error("cannot delete an active mission; stop it first");
        e.status = 409;
        throw e;
      }
      missions = all.filter((x) => x.id !== id);
      save();
      try { memory.sendAll?.({ type: "mission_deleted", id }); } catch {}
      return { id };
    }
    const arch = loadArchive();
    const am = arch.find((x) => x.id === id);
    if (!am) { const e = new Error("mission not found"); e.status = 404; throw e; }
    writeArchive(arch.filter((x) => x.id !== id));
    try { memory.sendAll?.({ type: "mission_deleted", id }); } catch {}
    return { id, archived: true };
  }

  function clearFinished() {
    const all = load();
    const kept = all.filter((x) => x.status === "running" || x.status === "waiting_human");
    const removed = all.length - kept.length;
    if (removed > 0) {
      missions = kept;
      save();
      try { memory.sendAll?.({ type: "missions_cleared", removed }); } catch {}
    }
    return { removed };
  }

  function reassignProject(sourceId, targetId, { targetMemoryScopeId = null, sourceMemoryScopeId = null, matchedMissionIds = null } = {}) {
    const all = load();
    const matchSet = Array.isArray(matchedMissionIds) ? new Set(matchedMissionIds.map(String)) : null;
    let moved = 0;
    for (const m of all) {
      const explicit = Array.isArray(m.projectIds) ? m.projectIds.map(String) : [];
      const hasExplicit = explicit.includes(sourceId);
      const isMatched = matchSet ? matchSet.has(m.id) : false;
      const scopeMatch = Boolean(sourceMemoryScopeId && m.projectScopeId === sourceMemoryScopeId);
      if (!hasExplicit && !isMatched && !scopeMatch) continue;

      const nextIds = explicit.filter((id) => id !== sourceId);
      if (!nextIds.includes(targetId)) nextIds.push(targetId);
      m.projectIds = nextIds;

      if (targetMemoryScopeId && (!m.projectScopeId || m.projectScopeId === sourceMemoryScopeId)) {
        m.projectScopeId = targetMemoryScopeId;
      }
      moved++;
      try { memory.sendAll?.({ type: "mission", mission: decorateMission(m) }); } catch {}
    }
    if (moved > 0) save();
    return { moved };
  }

  function listFileLocks(id) {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const bb = ensureBlackboard(m);
    return (bb.fileLocks || []).slice();
  }

  function acquireFileLock(id, body = {}) {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const files = body.files || (body.file ? [body.file] : []);
    if (!files.length) { const e = new Error("file or files is required"); e.status = 400; throw e; }
    const owner = String(body.owner || body.workerId || "worker").trim().slice(0, 80);
    const res = acquireLocksAtomic(m, { files, owner, workerId: body.workerId || null });
    if (!res.ok) {
      const e = new Error("file lock conflict: " + res.conflicts.map((c) => c.file + " held by " + c.heldBy).join(", "));
      e.status = 409;
      throw e;
    }
    save();
    broadcast(m);
    return { ok: true, acquired: res.acquired, locks: res.locks };
  }

  function releaseFileLock(id, body = {}) {
    const m = load().find((x) => x.id === id);
    if (!m) { const e = new Error("mission not found"); e.status = 404; throw e; }
    const files = body.files || (body.file ? [body.file] : []);
    const res = releaseLocksAtomic(m, { files, owner: body.owner || null, workerId: body.workerId || null });
    if (res.released > 0) {
      save();
      broadcast(m);
    }
    return res;
  }


  // Retention: trim bulky text of finished missions that ended before cutoffMs.
  // The mission record itself (title, goal, status, summary, PR links) stays.
  function pruneOldOutputs(cutoffMs) {
    const FINISHED = new Set(["done", "failed", "stopped", "cancelled", "budget_stopped", "error"]);
    const trimMission = (m) => {
      if (!m || m.outputsPrunedAt || !FINISHED.has(m.status)) return false;
      const end = Date.parse(m.finishedAt || m.updatedAt || m.createdAt || "");
      if (!Number.isFinite(end) || end >= cutoffMs) return false;
      const trim = (obj, key, keep) => {
        if (obj && typeof obj[key] === "string" && obj[key].length > keep) {
          obj[key] = keep > 0 ? obj[key].slice(0, keep) + "\n" + "[output pruned by retention]" : "[output pruned by retention]";
        }
      };
      trim(m, "lastSupervisorOutput", 2000);
      trim(m, "result", 4000);
      for (const w of m.workers || []) {
        trim(w, "output", 1000);
        trim(w, "stdoutTail", 0);
        trim(w, "stderrTail", 0);
        if (w.diffSummary && typeof w.diffSummary.diffStat === "string" && w.diffSummary.diffStat.length > 500) {
          w.diffSummary = { ...w.diffSummary, diffStat: w.diffSummary.diffStat.slice(0, 500) };
        }
      }
      if (m.supervisorRun) trim(m.supervisorRun, "output", 1000);
      m.outputsPrunedAt = new Date().toISOString();
      return true;
    };
    let n = 0;
    for (const m of load()) if (trimMission(m)) n++;
    if (n) save();
    let a = 0;
    const arch = loadArchive();
    for (const m of arch) if (trimMission(m)) a++;
    if (a) writeArchive(arch);
    return n + a;
  }

  function assignWorkerNode(missionId, workerId, topologyNodeId) {
    const m = load().find((x) => x.id === missionId);
    if (!m) bad("mission not found", 404);
    const w = (m.workers || []).find((x) => x.id === workerId);
    if (!w) bad("worker not found", 404);
    const nextId = topologyNodeId == null || String(topologyNodeId).trim() === "" ? null : String(topologyNodeId).trim();
    if (nextId) {
      const topo = lookupTopology(m.topologyId);
      if (!topo) bad("mission has no topology");
      const node = (topo.nodes || []).find((n) => n.kind === "agent" && n.id === nextId);
      if (!node) bad("topologyNodeId must be an agent node of the mission topology");
      w.topologyNodeId = node.id;
    } else {
      w.topologyNodeId = null;
    }
    m.updatedAt = nowIso();
    save();
    broadcast(m);
    return decorateMission(m);
  }

  function boot() {
    // Recover automatic reviews left waiting by earlier versions.
    for (const m of load()) {
      if (m.status !== "waiting_human" || !isAutoReview(m)) continue;
      try { settleReview(m, true, m.escalation?.reason || ""); }
      catch (e) { console.warn("review recovery: " + String(e?.message || e)); }
    }
    if (load().some((m) => m.status === "running")) ensureTimer();
  }

  return {
    boot,
    setProjects,
    setTriggers,
    list,
    listSummary,
    listProjectStats,
    toSummary,
    archivedCount,
    pruneOldOutputs,
    get,
    create,
    approve,
    reject,
    nudge,
    stop,
    resume,
    remove,
    clearFinished,
    reassignProject,
    assignWorkerNode,
    updateBlackboard,
    listFileLocks,
    acquireFileLock,
    releaseFileLock,
    allowedScopeIdsForActor,
    findBlackboardEntry,
    notePromotion,
    promoteBlackboardItem,
    promptFor,
    applyAction,
    runGate,
    postMailbox,
    pendingEscalations,
    tick,
  };
}

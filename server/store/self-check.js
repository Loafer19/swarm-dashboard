import { workerBaseType } from "./roles.js";
import { checklistLinesFor, reportIds } from "./memory-checks.js";
// Worker self-check before review.
// ONE shared checklist used by coding-worker prompts (check, fix, report a SELF-CHECK block)
// and reviewer prompts (same list, plus the worker's block as claims to verify).
// The block is parsed tolerantly and stored on the worker; it is never treated as proof.

export const SELF_CHECK_ITEMS = [
  { id: "goal", label: "Goal & acceptance criteria", hint: "every acceptance criterion and existing contract/convention is met (ids, enums, directions, graph edges)" },
  { id: "scope", label: "Diff scoped, no stray files", hint: "only files the task needs; no debug code, temp files, lock files or unrelated edits" },
  { id: "edge", label: "Error, restart & lifecycle paths", hint: "startup order, restart/reload, disconnect/reconnect, shutdown, corrupt or missing input" },
  { id: "security", label: "Security", hint: "auth, input validation, secrets, SSRF/injection incl. encoded forms" },
  { id: "checks", label: "Checks run on the real path", hint: "tests or light checks actually ran and exercise the changed behaviour, not a simplified model of it" },
  { id: "config", label: "Config & deploy", hint: "compose/env/service files still valid for real values (n.a. if untouched)" },
  { id: "ui", label: "UI at desktop and 390px", hint: "UI changes checked in a browser at desktop and 390px, incl. state after actions (n.a. if no UI change)" },
];

const IDS = SELF_CHECK_ITEMS.map((i) => i.id);
const ALIASES = {
  goal: "goal", goals: "goal", acceptance: "goal", criteria: "goal", requirements: "goal",
  scope: "scope", scoped: "scope", stray: "scope", files: "scope", diff: "scope",
  edge: "edge", edges: "edge", errors: "edge", error: "edge", restart: "edge", lifecycle: "edge", resilience: "edge",
  security: "security", sec: "security",
  checks: "checks", check: "checks", tests: "checks", test: "checks", testing: "checks", verification: "checks",
  config: "config", deploy: "config", deployment: "config", compose: "config",
  ui: "ui", ux: "ui", mobile: "ui", responsive: "ui",
};

export function checklistLines() {
  return SELF_CHECK_ITEMS.map((it, i) => (i + 1) + ". " + it.id + " — " + it.hint);
}

// res = resolveChecks() result, or null for the built-in 7 items (unchanged wording).
function planLines(res) {
  return res ? checklistLinesFor(res) : checklistLines();
}
function planIds(res) {
  return res ? reportIds(res) : IDS;
}

// Coding worker: check, fix, then report the block.
function emptyChecklist(res) {
  return Boolean(res) && !(res.applied || []).length && !(res.conditional || []).length;
}

export function workerSelfCheckBlock(res = null) {
  if (emptyChecklist(res)) return "SELF-CHECK: no checks are configured.";
  return [
    "SELF-CHECK BEFORE YOU FINISH (reviewers rejected most recent work for missed criteria, restart/error paths and checks that did not exercise the real behaviour):",
    ...planLines(res),
    "Check your diff against each item and fix what fails before finishing. Then end your final report with exactly this block, one line per item, status pass, fail or n.a., plus short evidence (command + result, file:line):",
    "SELF-CHECK",
    ...planIds(res).map((id) => "- " + id + ": pass|fail|n.a. — evidence"),
  ].join("\n");
}

export function nudgeMessage(selfCheck, res = null) {
  const why = !selfCheck || selfCheck.status === "missing"
    ? "your final report has no SELF-CHECK block"
    : "your SELF-CHECK reports failing or unreported items: " + (selfCheck.items || []).filter((i) => i.status !== "pass" && i.status !== "na").map((i) => i.id + "=" + i.status).join(", ");
  return [
    "Self-check follow-up (one time only): " + why + ".",
    "Re-check your work against the checklist, fix any failures, commit the fixes on your current branch, and finish with the block:",
    "SELF-CHECK",
    ...planIds(res).map((id) => "- " + id + ": pass|fail|n.a. — evidence"),
    "If an item cannot be fixed, mark it fail and say why. This is the only follow-up; the work goes to review afterwards.",
  ].join("\n");
}

function fmtItem(i) {
  return "- " + i.id + ": " + (i.status === "na" ? "n.a." : i.status) + (i.evidence ? " — " + i.evidence : "");
}

// Reviewer: same checklist + worker claims to verify.
export function reviewerSelfCheckBlock(claims = [], res = null) {
  const lines = emptyChecklist(res)
    ? ["REVIEW CHECKLIST: no checks are configured."]
    : [
    "REVIEW CHECKLIST (the same list coding workers self-check before review):",
    ...planLines(res),
  ];
  const withClaims = claims.filter((c) => c && c.selfCheck);
  if (withClaims.length) {
    lines.push("", "WORKER SELF-CHECK CLAIMS — these are claims to verify against the diff and by running checks, NOT proof. A claimed pass can be wrong.");
    for (const c of withClaims) {
      const sc = c.selfCheck;
      lines.push("Worker " + c.id + " \"" + String(c.title || "").slice(0, 80) + "\" (self-check " + sc.status + (sc.nudged ? ", after one follow-up" : "") + "):");
      if (sc.status === "missing" || !(sc.items || []).length) lines.push("- (no SELF-CHECK block reported)");
      else for (const i of sc.items) lines.push(fmtItem(i));
    }
  }
  return lines.join("\n");
}

function normStatus(raw) {
  const s = String(raw || "").toLowerCase().replace(/[*_`]/g, "").trim();
  if (!s) return null;
  if (/^(n\.?\/?a\.?|na|not applicable|skip(ped)?|-|—)$/.test(s)) return "na";
  if (/^(pass(ed)?|ok|okay|yes|done|✅|✔|✓|green)$/.test(s)) return "pass";
  if (/^(fail(ed|ure)?|no|missing|broken|❌|✗|✘|red)$/.test(s)) return "fail";
  if (/^(partial|warn(ing)?|todo|pending|unknown|\?)$/.test(s)) return "fail";
  return null;
}

function normId(raw, ids = null) {
  const s = String(raw || "").toLowerCase().replace(/[*_`\[\]()#]/g, " ").trim();
  if (!s) return null;
  // Full ids win over prefixes; among matching prefixes the longest expected id wins.
  const known = (ids || SELF_CHECK_ITEMS).filter((x) => x && x.id).slice()
    .sort((a, b) => String(b.id).length - String(a.id).length);
  const exact = known.find((x) => String(x.id).toLowerCase() === s);
  if (exact) return exact.id;
  const prefixed = known.find((x) => {
    const id = String(x.id).toLowerCase();
    return s.startsWith(id) && /^[\s:—–|]/.test(s.slice(id.length));
  });
  if (prefixed) return prefixed.id;
  // An unknown hyphenated id must not overwrite a default that shares its prefix.
  const token = s.split(/[\s:|]+/).filter(Boolean)[0] || "";
  if (/[a-z0-9]-+[a-z0-9]/.test(token)) return null;
  const first = s.split(/[\s:—–-]+/).filter(Boolean)[0];
  if (ALIASES[first]) return ALIASES[first];
  for (const [k, v] of Object.entries(ALIASES)) if (s.startsWith(k)) return v;
  if (/390|mobile|responsive/.test(s)) return "ui";
  if (/restart|reconnect|shutdown|error/.test(s)) return "edge";
  if (/stray|scope/.test(s)) return "scope";
  if (/acceptance|criteri|goal/.test(s)) return "goal";
  return null;
}

function cleanEvidence(s) {
  return String(s || "").replace(/^[.\s]*(?:[—–:|\-]+[.\s]*)*/, "").replace(/[*_`]+$/, "").trim().slice(0, 240);
}

function itemFromObject(o, ids = null) {
  if (!o || typeof o !== "object") return null;
  const id = normId(o.id ?? o.item ?? o.name ?? o.check, ids);
  const status = normStatus(o.status ?? o.result ?? o.state);
  if (!id || !status) return null;
  return { id, status, evidence: cleanEvidence(o.evidence ?? o.note ?? o.details ?? "") };
}

function parseJsonBlock(text, ids = null) {
  const out = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fence.exec(text))) {
    const body = m[1];
    if (!/self.?check/i.test(body)) continue;
    try {
      const j = JSON.parse(body);
      const arr = Array.isArray(j) ? j : (j.selfCheck || j.self_check || j["self-check"] || j.items);
      if (Array.isArray(arr)) for (const o of arr) { const it = itemFromObject(o, ids); if (it) out.push(it); }
      else if (arr && typeof arr === "object") {
        for (const [k, v] of Object.entries(arr)) {
          const it = typeof v === "object" ? itemFromObject({ id: k, ...v }, ids) : itemFromObject({ id: k, status: v }, ids);
          if (it) out.push(it);
        }
      }
    } catch { /* tolerate broken JSON; line parsing below may still find items */ }
  }
  return out;
}

// An unfilled template such as pass|fail|n.a. is not a reported result.
function continuesWithAlternative(rest) {
  return /^\s*[\]*_]*\s*(?:\||\/|,|\bor\b)\s*[\[*_]*\s*(?:pass(?:ed)?|fail(?:ed|ure)?|n\/a|n\.a\.?|na|ok|❌|✅)(?=$|[^a-z0-9])/i.test(String(rest || ""));
}

function parseLine(line, ids = null) {
  let l = String(line || "").trim();
  if (!l || /^\|?[\s:|-]+\|?$/.test(l)) return null;
  l = l.replace(/^\s*(?:[-*+•]|\d+[.)]|\[[ xX]\])\s*/, "").replace(/\*\*/g, "").replace(/`/g, "");
  // table row: | goal | pass | evidence |
  if (l.startsWith("|")) {
    const cells = l.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length >= 2) {
      const id = normId(cells[0], ids);
      const status = normStatus(cells[1]);
      if (cells.length >= 3 && continuesWithAlternative("| " + cells[2])) return null;
      if (id && status) return { id, status, evidence: cleanEvidence(cells.slice(2).join(" ")) };
      return null;
    }
    l = cells.length ? cells[0] : l;
  }
  // "goal: pass — evidence", "goal — PASS: evidence", "[pass] goal — evidence", "goal ✅ evidence"
  let m = l.match(/^\[?\s*(pass(?:ed)?|fail(?:ed)?|n\.?\/?a\.?|ok|✅|❌|✓|✗)\s*\]?\s+([a-zA-Z][\w .\/&-]{0,40}?)\s*(?:[:—–|-]\s*(.*))?$/i);
  if (m) {
    const id = normId(m[2], ids);
    const status = normStatus(m[1]);
    if (id && status) return { id, status, evidence: cleanEvidence(m[3]) };
  }
  m = l.match(/^([a-zA-Z0-9][\w .\/&()'-]{0,48}?)\s*(?::|—|–|\||-{1,2}>?|=)\s*(?:\[)?\s*(pass(?:ed)?|fail(?:ed|ure)?|n\.?\/?a\.?|na|not applicable|ok|partial|✅|❌|✓|✗)\b\]?\s*(.*)$/i);
  if (m) {
    const id = normId(m[1], ids);
    const status = normStatus(m[2]);
    if (id && status && continuesWithAlternative(m[3])) return null;
    if (id && status) return { id, status, evidence: cleanEvidence(m[3]) };
  }
  m = l.match(/^([a-zA-Z][\w .\/&'-]{0,40}?)\s+(✅|❌|✓|✗)\s*(.*)$/);
  if (m) {
    const id = normId(m[1], ids);
    const status = normStatus(m[2]);
    if (id && status) return { id, status, evidence: cleanEvidence(m[3]) };
  }
  return null;
}

// Returns { status: "pass"|"fail"|"incomplete"|"missing", items: [...], reported: n }
export function parseSelfCheck(text, expected = null) {
  const ids = Array.isArray(expected) ? expected.map((x) => (typeof x === "string" ? { id: x } : x)) : null;
  const raw = String(text || "");
  if (!raw.trim()) return summarize([], ids);
  const t = raw.split("\n").filter((l) => !/^\s*\{"type"/.test(l)).join("\n");
  const found = new Map();
  const add = (it) => { if (it) found.set(it.id, it); }; // later mentions win (e.g. after a nudge)
  for (const it of parseJsonBlock(t, ids)) add(it);

  const lines = t.split("\n");
  // Prefer lines after the last SELF-CHECK header; fall back to checklist-looking lines anywhere.
  let headerIdx = -1;
  lines.forEach((l, i) => { if (/self[\s_-]*check/i.test(l) && !/before you finish|follow-up/i.test(l)) headerIdx = i; });
  const scan = (from, to) => {
    let hits = 0;
    for (let i = from; i < to; i++) {
      const it = parseLine(lines[i], ids);
      if (it) { add(it); hits++; }
      else if (hits && /^\s*#{1,6}\s/.test(lines[i])) break;
    }
    return hits;
  };
  let hits = headerIdx >= 0 ? scan(headerIdx + 1, Math.min(lines.length, headerIdx + 40)) : 0;
  if (!hits && headerIdx > 0) hits = scan(Math.max(0, headerIdx - 12), headerIdx); // block above a trailing header
  if (!hits && headerIdx < 0) {
    // No header: accept only if at least 3 distinct checklist ids appear as "id: status" lines.
    const loose = new Map();
    for (const l of lines) { const it = parseLine(l, ids); if (it) loose.set(it.id, it); }
    const need = ids ? Math.min(3, ids.filter((x) => !x.conditional).length || 1) : 3;
    if (loose.size >= need) for (const it of loose.values()) add(it);
  }
  return summarize([...found.values()], ids);
}

function summarize(items, ids = null) {
  const all = ids ? ids.map((x) => x.id) : IDS;
  // Conditional domain checks count only when the worker reported them.
  const required = ids ? ids.filter((x) => !x.conditional).map((x) => x.id) : IDS;
  const order = new Map(all.map((id, i) => [id, i]));
  const sorted = items.filter((i) => order.has(i.id)).slice().sort((a, b) => order.get(a.id) - order.get(b.id));
  if (!sorted.length) {
    if (ids && !required.length) return { status: "pass", items: [], reported: 0, passed: 0, failed: 0, missingIds: [] };
    return { status: "missing", items: [], reported: 0, passed: 0, failed: 0 };
  }
  const failed = sorted.filter((i) => i.status === "fail").length;
  const passed = sorted.filter((i) => i.status === "pass").length;
  const missingIds = required.filter((id) => !sorted.some((i) => i.id === id));
  const status = failed ? "fail" : missingIds.length ? "incomplete" : "pass";
  return { status, items: sorted, reported: sorted.length, passed, failed, missingIds };
}

export function needsNudge(selfCheck) {
  return !selfCheck || selfCheck.status !== "pass";
}

const REPORT_ONLY_RE = /(report[- ]only|analy[sz]e|analysis|research|audit|investigate|review only|проаналіз|дослід|аудит|звіт)/i;
const CODE_RE = /(\bimplement|\bfix\b|\bbuild\b|\badd\b|\bchange\b|refactor|pull request|\bPR\b|commit|branch|реаліз|виправ|додай|зроби)/i;

// Which workers go through the self-check. Coders only; skip reviewer/researcher/qa and report-only tasks.
export function selfCheckApplies(w, m = null) {
  if (!w || workerBaseType(w) !== "code") return false;
  const text = String(w.title || "") + "\n" + String(w.prompt || "");
  if (REPORT_ONLY_RE.test(text) && !CODE_RE.test(text)) return false;
  if (m && REPORT_ONLY_RE.test(String(m.title || "")) && !CODE_RE.test(String(m.title || "") + "\n" + text)) return false;
  return true;
}

export function isReviewerLike(w) {
  return Boolean(w) && workerBaseType(w) === "review";
}

// Keep the checklist and footer when the task body is too long.
export function fitSelfCheckPrompt(body, check, footer, cap) {
  const tail = (check ? ["", check, footer] : [footer]).join("\n");
  const full = body + "\n" + tail;
  if (full.length <= cap) return full;
  if (!check) return full.slice(0, cap);
  // Reviewer claims are optional detail; keep the checklist itself if claims alone are too large.
  let kept = check;
  const maxCheck = Math.max(0, Math.floor(cap / 2) - footer.length);
  if (kept.length > maxCheck) {
    const cut = kept.lastIndexOf("\n", maxCheck);
    kept = kept.slice(0, cut > 0 ? cut : maxCheck);
  }
  const suffix = "\n\n" + kept + "\n" + footer;
  const marker = "\n… [prompt shortened]\n";
  return body.slice(0, Math.max(0, cap - suffix.length - marker.length)) + marker + suffix;
}

export function mergeSelfCheckOutput(previous, current) {
  const a = String(previous || "");
  const b = String(current || "");
  if (!a) return b;
  if (!b || a === b) return a;
  if (b.includes(a)) return b;
  return a + "\n\n--- Self-check follow-up ---\n" + b;
}

export function mergeFollowUpSelfCheck(previous, output, expected = null) {
  const parsed = parseSelfCheck(output, expected);
  if (!previous || previous.status === "missing" || parsed.status === "pass") return parsed;
  if (parsed.status === "missing") return previous;
  const byId = new Map((previous.items || []).map((i) => [i.id, i]));
  for (const i of parsed.items) byId.set(i.id, i);
  const ids = Array.isArray(expected) ? expected.map((x) => (typeof x === "string" ? { id: x } : x)) : null;
  return summarize([...byId.values()], ids);
}

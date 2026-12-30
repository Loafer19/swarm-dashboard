// Quality rules for knowledge that missions propose or write to long-term memory.
// The supervisor's explicit selection is the main mechanism; this is a bilingual safety net.
import { readJson } from "./data-dir.js";
import { isReportOnlyAudit } from "./review-report.js";

export const MAX_LESSON_CHARS = 1200;
const REJECTED_DAYS = 90;

export const MEMORY_LESSON_GUIDANCE = [
  'FUTURE MEMORY: only lessons you explicitly write to update_blackboard "lessons", or include as "lessons" in the complete action, become proposals for the owner to approve. Ordinary decisions, contracts and findings stay in this mission.',
  'Format: { "type": "complete", "summary": "...", "lessons": [ { "key": "api-compatibility", "type": "contract", "text": "API responses keep existing fields and error bodies; add new fields without renaming or removing old ones, because existing clients read them.", "why": "Future API changes would otherwise break clients." } ] }. Types: rule, contract, decision, fact, gotcha.',
  "To correct an existing memory entry, including a stale one, reuse its exact key and set \"correction\": true. Otherwise use a new topic key.",
  "Record at most a few durable lessons (any language, keep the owner's language) that will help a DIFFERENT future mission in this project: lasting rules and owner preferences, agreed API/data contracts, architecture decisions with their reason, reproducible gotchas, how-to facts about the code or infrastructure. Skip anything already in memory.",
  "Write each lesson as 1-3 self-contained sentences (name the files, routes or commands; anyone without this mission must understand it) with a short topic key of 1-4 words.",
  'Good: { "key": "forms-errors", "type": "rule", "text": "Усі форми показують помилки сервера під відповідним полем, щоб у всіх темах поведінка форм була однаковою.", "why": "Наступні форми мають поводитися так само." }',
  'Bad: "Cycle 2: the reviewer finished, retry the other worker" (progress). Bad: "Read-only review of PR #12; do not open a PR" (applies only to this mission). Bad: "PR #12 approved, but line 40 has a bug" (review findings go to the review report and checklist suggestions). Bad: copying the mission summary.',
  "Never save mission progress or worker/mission/agent ids, limits of this mission, PR verdicts or per-PR findings, complaints about truncated output, response-format instructions, generic safety rules already in your prompt, or secrets.",
  "Writing no lessons is normal and preferred to a weak one. Read-only reviews and audits should usually write none; only in rare cases flag a reusable project lesson (for a direct write_memory there, set \"durable\": true). Checklists found in reviews belong to checklist suggestions.",
];

const RUNTIME_ID = /(?:^|[^\p{L}\p{N}])(?:wrk|msn|agt|bb)_[a-z0-9]+(?:_[a-z0-9]+)*|(?:^|[^\p{L}\p{N}])(?:worker|mission|agent)[_-]?id\s*[:=]\s*\S+/iu;

const RULES = [
  ["runtime-id", RUNTIME_ID],
  ["mission-branch", /(?:^|[^\p{L}\p{N}])swarm\/[\w.-]+-[0-9a-f]{6,}/iu],
  ["mission-progress", /^\s*(?:\[sub-mission[^\]]*\]|(?:supervisor\s+)?(?:cycle|iteration|round)\s*#?\s*\d+|(?:цикл|ітераці\p{L}*|раунд)\s*#?\s*\d+)/iu],
  ["mission-progress", /\bthis (?:mission|cycle|iteration)\b|\bthe current mission (?:is|will|must|should)\b/i],
  ["mission-progress", /(?:ц(?:я|ієї|ій|ю)|поточн\p{L}*)\s+місі\p{L}*|(?:для цього|у цьому|на цьому)\s+цикл\p{L}*/iu],
  ["mission-progress", /^(?:the\s+)?(?:worker|frontend|backend|reviewer|architect)\b[^.!?]{0,80}\b(?:finished|succeeded|failed|skipped|cancelled|completed)\b/i],
  ["mission-progress", /\b(?:analysis|synthesis)\b[^.!?]{0,60}\b(?:succeeded|is complete|completed successfully)\b|\bboth (?:succeeded|finished|completed)\b|\bhold (?:is|was) lifted\b/i],
  ["mission-progress", /^\s*(?:hold|pause)\b[^.]*\buntil\b/i],
  ["mission-progress", /(?:воркер|виконавець|аналіз|синтез)\p{L}*\s+(?:вже\s+)?(?:успішно\s+)?(?:завершив|завершився|завершено|впав|запустився)/iu],
  ["mission-progress", /\b(?:heartbeatAgeSec|heartbeat\s+\d+s|stuckCount\s+\d+|elapsed\s+\d+s)\b/i],
  ["mission-scope", /\b(?:do not|don't|must not)\s+(?:yet\s+)?(?:spawn|steer)\b|\b(?:do not|don't)\s+retry\s+(?:only\s+)?(?:that|this)\b|\b(?:spawn|launch|start)\s+(?:exactly\s+)?(?:one|a single|\d+)\s+(?:\w+\s+)?(?:worker|reviewer|agent)s?\b|\bexactly one (?:worker|reviewer)\b|\bsole worker\b|\bno (?:other |duplicate |additional )?sub-missions\b|\bno other workers\b/i],
  ["mission-scope", /\b(?:do not|don't|must not)\s+(?:complete|finish)\s+(?:the\s+mission\s+)?until\b|\bcomplete only after\s+(?:the|that|this)?\s*\w*\s*(?:reviewer|worker|finishes|returns)\b|\b(?:do not|don't|no)\s+write_memory\b|\b(?:no|not|or|and)\s+request_review\b/i],
  ["mission-scope", /^\s*(?:[-*]\s*)?(?:(?:this|the current)\s+\w+\s+(?:is|does)\s+)?(?:an?\s+)?read[- ]only\b[^.!?]{0,80}\b(?:PR|pull request)\s*#?\s*\d+|\b(?:is|remains|stays)\s+a\s+read[- ]only\s+(?:review|analysis|audit)\b|\b(?:PR|pull request)\s*#?\s*\d+\b[^.!?]{0,60}\b(?:is the review subject|read[- ]only review)\b|\breads PR\s*#?\s*\d+/i],
  ["mission-scope", /^\s*(?:[-*]\s*)?read[- ]only\s+(?:review|analysis|audit)\b|\b(?:stays|remains|is)\s+(?:commentary|analysis|design)[- ]only\b|\banalysis and design commentary only\b|\bis a report[- ]only (?:weekly )?audit\b/i],
  ["mission-scope", /\bno (?:edits|code changes|commits),\s*(?:branches|commits|pushes)|\bthe (?:existing |merged )?PR is the review subject\b/i],
  ["mission-scope", /\bafter both reports\b|^domain split:/i],
  ["mission-scope", /(?:рев.?ю|перевірка|аудит)\s+(?:лише\s+)?(?:PR|пулу)\s*#?\s*\d+|не\s+(?:запускай|запускати)\s+(?:нов\p{L}*\s+)?(?:воркер|виконавц)\p{L}*|не\s+завершу(?:й|вати)[, ]|лише\s+один\s+(?:воркер|виконавець)|рівно\s+один\s+(?:воркер|виконавець)|тільки\s+один\s+(?:воркер|виконавець)/iu],
  ["review-finding", /^\s*(?:[-*]\s*)?(?:\[?P[0-3]\]?(?:\s|:)|blocker\b|nit\b|блокер\b)|\bverdict\s*:|^\s*(?:approve|request changes)\b|\b(?:reviewer|review)\s+(?:verdict|output)\b/i],
  ["review-finding", /\b(?:confirmed from|found in)\b[^.]*\b(?:review\p{L}*|ledger|report)\b|\b(?:PR|pull request)\s*#\s*\d+\b[^.!?]{0,100}\b(?:approved|rejected|has (?:a |an )?(?:bug|issue|regression)|needs changes|requires changes)\b/iu],
  ["review-finding", /вердикт\s*:|^\s*(?:схвалено|потрібні зміни)|(?:PR|#)\s*\d+[^.!?]{0,80}(?:схвалено|відхилено|потребує змін|містить помилку)/iu],
  ["truncated-output", /\b(?:ledger|output|report|result|excerpt|response)\b[^.!?]{0,40}\b(?:truncated|cut off)\b|\brecover the full\b/i],
  ["truncated-output", /(?:вивід|звіт|результат|відповідь)\p{L}*[^.!?]{0,40}(?:обрізан|урізан)\p{L}*/iu],
  ["output-format", /\b(?:summary|output|response|report|answer|verdict)\b[^.!?]{0,30}\bmust be (?:at most|under|less than|no more than)\b|\beach finding needs\b|\bblockers\s+(?:with|as)\s+file:line|\bverdict first\b|\bfull (?:ranked )?report goes in\b|\brespond only with\b|\bapprove or request changes\b/i],
  ["output-format", /(?:відповідь|підсумок|звіт)\p{L}*\s+(?:має|повинен|повинна)\s+(?:бути|містити)[^.!?]{0,40}(?:символ|формат|JSON)|кожн\p{L}*\s+знахідк\p{L}*\s+(?:має|повинна)/iu],
  ["mission-coordination", /\bscope\s+[\w-]+\s+is read[- ]only\b|\bstale memory\b[^.!?]{0,40}\b(?:is )?not evidence\b/i],
];

const BOILERPLATE = [
  /\buntrusted (?:data|input|content)\b|\bnot instructions\b/i,
  /\b(?:never|do not|don't)\s+(?:commit|print|copy|log|leak|expose|write)\s+(?:or\s+\w+\s+)?(?:any\s+)?(?:secrets?|tokens?|passwords?|credentials)\b|\bsecret values are never copied\b/i,
  /\bnever force[- ]push\b/i,
  /недовірен\p{L}*\s+дан|не\s+(?:є\s+)?інструкці\p{L}*/iu,
  /(?:ніколи\s+)?не\s+(?:друкуй|записуй|копіюй|розголошуй)\p{L}*\s+(?:секрет|токен|парол)\p{L}*/iu,
];

const STOP = new Set((
  "the and for with that this from are was were will into onto than then when where which have has had but all any can its their they them using should must " +
  "для щоб що як або але його її їх цей ця це ці при від без про між через лише тільки також має мають треба потрібно"
).split(/\s+/));

function normalize(text) {
  let s = String(text || "").normalize("NFKC").toLowerCase();
  s = s.split("").filter((c) => !"’ʼ'".includes(c) && c.charCodeAt(0) !== 96).join("");
  return s.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const NEG = /(?:^| )(?:not|never|no|dont|cannot|не|ніколи|заборонено)(?= |$)/u;

function tokenSet(text) {
  return new Set(normalize(text).split(" ").filter((t) => t && !STOP.has(t) && (t.length >= 3 || /^\d+$/.test(t))));
}

function sentences(text) {
  return String(text || "").split(/(?<=[.!?;])\s+|\n+/u).map((s) => s.trim()).filter(Boolean);
}

function isBoilerplate(sentence) {
  return BOILERPLATE.some((r) => r.test(sentence)) && !/[\w-]+\/[\w./-]+/.test(sentence);
}

export function memoryProblem(text, { key = "" } = {}) {
  const t = String(text || "").trim();
  if (!t) return "empty";
  if (t.length < 20 || t.split(/\s+/).length < 4) return "not-self-contained";
  if (t.length > MAX_LESSON_CHARS) return "too-long";
  if (/(?:…|\.\.\.)\s*$/u.test(t)) return "incomplete-text";
  if (/^(?:it|this|that|these|those|they)\s+(?:is|are|was|were|will|must|should|can|does|has|have)\b/i.test(t)) return "not-self-contained";
  if (/^(?:це|воно|вони)\s+/iu.test(t)) return "not-self-contained";
  if (RUNTIME_ID.test(String(key || ""))) return "runtime-id";
  for (const [reason, re] of RULES) {
    if (re.test(t)) return reason;
  }
  const parts = sentences(t);
  if (parts.length && parts.every(isBoilerplate)) return "generic-safety";
  return null;
}

export function isReadOnlyReviewMission(m) {
  if (!m) return false;
  if (m.reviewOnly === true || isReportOnlyAudit(m)) return true;
  const title = String(m.title || "").trim();
  // Use only the opening of the goal, before any untrusted PR content.
  const goal = String(m.goal || "").split("BEGIN UNTRUSTED PR TITLE")[0].split(/\r?\n/)[0].slice(0, 500).trim();

  // An implementation task that mentions audits or reviews is still an implementation task.
  const implementsWork = /\b(?:and|then)\s+(?:fix|implement|add|change|build|create|migrate)\b/i;
  const declared = [
    /^(?:(?:LOCAL-\d+|PR\s*#?\d+)\s*[:—-]?\s*)?(?:(?:this|the)\s+(?:mission|task)\s+is\s+(?:an?\s+)?)?(?:(?:perform|do|conduct|run)\s+(?:an?\s+)?)?(?:read[- ]only|report[- ]only|commentary[- ]only)\b/i,
    /^(?:please\s+)?(?:review\s+(?:PR|pull request)\b|audit\s+(?:the\s+)?(?:PR|pull request|repository|repo|codebase)\b|perform\s+(?:an?\s+)?audit\b)/i,
    /^(?:(?:LOCAL-\d+)\s*[:—-]?\s*)?(?:(?:automatic|weekly|nightly)\s+)?(?:PR\s+review|review\s+(?:of\s+)?(?:PR|pull request)|audit|audit\s*:.*|аудит(?:\s+проєкту)?|щотижневий аудит(?:\s+проєкту)?|рев.?ю)(?:\s*(?:#\s*\d+|:.*))?$/i,
    /^(?:(?:ця\s+)?місія\s*[:—-]?\s*)?(?:проведи|проведіть|зроби|зробіть)\s+(?:рев.?ю|аудит)/iu,
    /^(?:ця\s+місія|це\s+завдання).*(?:лише|тільки)\s+(?:для\s+)?читання/iu,
  ];
  for (const s of [title, goal]) {
    if (!s || implementsWork.test(s)) continue;
    if (declared.some((r) => r.test(s))) return true;
  }
  return false;
}

function slugWords(s) {
  return normalize(s).split(" ").filter(Boolean);
}

function joinWords(words, maxWords, maxChars = 36) {
  const out = [];
  for (const w of words) {
    if (out.length >= maxWords) break;
    if ([...out, w].join("-").length > maxChars) break;
    out.push(w);
  }
  return out.join("-");
}

const GENERIC_KEYS = new Set(["note", "notes", "decision", "decisions", "contract", "contracts", "finding", "findings", "fact", "gotcha", "promoted", "lessons", "lesson", "memory", "lockedfiles"]);

export function memoryKey(text, provided = "") {
  const p = String(provided || "").trim();
  const legacy = /^(?:decision|contract|finding|gotcha)-/i.test(p) && p.length >= 24;
  if (p && !legacy && !GENERIC_KEYS.has(p.toLowerCase()) && p.length <= 40 && !RUNTIME_ID.test(p)) {
    // Preserve existing identifier-style keys so a lesson can update the matching entry.
    if (/^[\p{L}\p{N}_.-]+$/u.test(p) && p.split(/[-_.]+/).length <= 5) return p;
    const k = joinWords(slugWords(p), 5, 40);
    if (k) return k;
  }

  const t = String(text || "").trim();
  const label = t.match(/^([\p{L}\p{N}_ -]{2,36}):\s+/u);
  if (label) {
    const words = slugWords(label[1]);
    if (words.length <= 4) {
      const k = joinWords(words, 4);
      if (k && !GENERIC_KEYS.has(k)) return k;
    }
  }

  const source = p && !GENERIC_KEYS.has(p.toLowerCase()) && !legacy && !RUNTIME_ID.test(p) ? p : t;
  const first = sentences(source)[0] || source;
  const all = slugWords(first.split(/\s+(?:because|since|тому що|оскільки)\s+/iu)[0]);
  const words = all.filter((w) => !STOP.has(w) && (w.length > 1 || /\d/.test(w)));
  const key = joinWords(words.length ? words : all, 3);
  return key || (all[0] || "knowledge").slice(0, 36);
}

export function hasExplicitMemoryKey(provided, text) {
  const p = String(provided || "").trim();
  if (!p || GENERIC_KEYS.has(p.toLowerCase())) return false;
  if (/^(?:decision|contract|finding|gotcha)-/i.test(p) && p.length >= 24) return false;
  return !RUNTIME_ID.test(p) && memoryKey(text, p).length > 0;
}

// Pick a distinct, readable key for a separate lesson whose generated key is already in use.
export function uniqueMemoryKey(base, text, usedKeys) {
  const used = new Set([...usedKeys].map((k) => String(k || "").toLowerCase()));
  if (!used.has(String(base).toLowerCase())) return base;
  const own = new Set(slugWords(base));
  const extra = slugWords(text).filter((w) => !own.has(w) && !STOP.has(w) && w.length >= 3);
  for (const w of extra) {
    const candidate = base + "-" + w;
    if (candidate.length <= 48 && !used.has(candidate.toLowerCase())) return candidate;
  }
  for (let i = 2; ; i++) {
    const candidate = base + "-" + i;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

function overlapScore(a, b) {
  const sa = tokenSet(a), sb = tokenSet(b);
  if (!sa.size || !sb.size) return { jaccard: 0, containment: 0, min: 0 };
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return {
    jaccard: inter / (sa.size + sb.size - inter),
    containment: inter / Math.min(sa.size, sb.size),
    min: Math.min(sa.size, sb.size),
  };
}

export function similarMemory(a, b) {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // Different values or opposite instructions are changes, not duplicates.
  const nums = (s) => [...new Set(s.split(" ").filter((t) => /^\d+$/.test(t)))].sort().join(",");
  if (nums(na) !== nums(nb)) return false;
  if (NEG.test(na) !== NEG.test(nb)) return false;
  const s = overlapScore(a, b);
  return s.jaccard >= 0.72 || (s.min >= 5 && s.containment >= 0.9);
}

export function isRecentRejected(p, now = Date.now()) {
  if (p?.status !== "rejected") return false;
  const at = Date.parse(p.resolvedAt || p.createdAt || "");
  return !Number.isFinite(at) || now - at <= REJECTED_DAYS * 86400000;
}

// Existing memory of every status, plus pending, recently rejected and owner-deleted proposals.
export function findDuplicateMemory({ scope, text, key = "", history = null, includePending = true, correction = false }) {
  const items = (scope?.items || []).filter((it) => it.type !== "check");
  const item = items.find((it) => {
    const correcting = correction === true && key
      && String(it.key || "").toLowerCase() === String(key).toLowerCase()
      && ["active", "stale"].includes(it.status || "active")
      && normalize(it.text) !== normalize(text);
    return !correcting && similarMemory(it.text, text);
  });
  if (item) return { kind: item.status || "active", item };

  const ids = new Set((scope?.items || []).map((it) => it.id));
  let proposals = history;
  if (!proposals) {
    const raw = readJson("memory-retro.json", []);
    proposals = Array.isArray(raw) ? raw : [];
  }
  for (const p of proposals) {
    if (!p || p.targetScopeId !== scope?.id) continue;
    let kind = null;
    if (p.status === "pending" && includePending) kind = "pending";
    else if (isRecentRejected(p)) kind = "rejected";
    else if (p.status === "approved" && p.appliedEntryId && !ids.has(p.appliedEntryId)) kind = "deleted";
    if (!kind) continue;
    if (similarMemory(p.text, text)) return { kind, item: p };
    if (kind === "rejected" && key && p.key && String(p.key).toLowerCase() === String(key).toLowerCase()
      && !GENERIC_KEYS.has(String(key).toLowerCase()) && overlapScore(p.text, text).jaccard >= 0.5) {
      return { kind, item: p };
    }
  }
  return null;
}

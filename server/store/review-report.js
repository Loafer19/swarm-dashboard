// Extract the reviewer's own verdict and report, dropping progress chatter and stream logs.
const VERDICT = "(?:request(?:ed)?[ _-]+changes|changes[ _-]+requested|approve[d]?|потрібні зміни|потребує змін|схвалено)";
const START = new RegExp("^(" + VERDICT + ")(.*)$", "i");
const GLUED = new RegExp("([.!])((?:\\*\\*)?" + VERDICT + "(?:\\*\\*)?[.!]?)\\s*$", "i");
const LABEL = /^(?:(?:final|overall)\s+)?(?:verdict|вердикт)\s*:?\s*$/i;

const clip = (s, n) => {
  const t = String(s || "");
  return t.length > n ? t.slice(0, Math.max(0, n - 1)).trimEnd() + "…" : t;
};
const one = (s) => String(s || "").replace(/\s+/g, " ").trim();

function isNoise(line) {
  if (/^\s*\{\s*"(?:type|subtype|session_id|tool_call)"\s*:/.test(line)) return true;
  return /session_id\\*"\s*:/.test(line) && /(?:tool_call|thinking|timestamp_ms)/.test(line);
}

function plain(line) {
  return String(line || "").trim()
    .replace(/^#{1,6}\s*/, "")
    .replace(/\*\*|__|\x60/g, "")
    .replace(/^\*(.*)\*$/, "$1")
    .trim();
}

function isHeadingLine(line) {
  return /^\s{0,3}#{1,6}\s+/.test(String(line || ""));
}

function parseLine(raw, underVerdict = false) {
  const trimmed = String(raw || "").trim();
  if (!trimmed || trimmed.startsWith(">")) return null;
  let s = plain(trimmed);
  let explicit = underVerdict;
  if (/^[-*+]\s+/.test(s)) {
    s = s.replace(/^[-*+]\s+/, "");
    if (!/^(?:(?:final|overall)\s+)?(?:verdict|вердикт)\s*:/i.test(s)) return null;
  }
  s = s.replace(/^(?:✅|🔁|❌|🔴|🟢|⚠️?)\s*/u, "");
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(/^(?:(?:(?:final|overall)\s+)?(?:verdict|вердикт)|review(?:\s+verdict)?)\s*:\s*/i, () => { explicit = true; return ""; });
    s = s.replace(/^PR\s*#\d+\s*[:—–-]\s*/i, "");
    if (s === before) break;
  }
  const m = START.exec(s.trim());
  if (!m) return null;
  const rest = m[2].trim();
  if (/^(?:[/|]|or\b|або\b)/i.test(rest)) return null;
  if (rest.includes("?") || /^\(.*\|.*\)$/.test(rest)) return null;
  if (/^[,]\s*(?:or|або)\b/i.test(rest)) return null;
  if (/^[,/|]\s*(?:approve|request changes)/i.test(rest)) return null;
  const withNotes = /^with\s+(?:(?:only\s+)?(?:minor|optional|non[- ]blocking)\s+)?(?:comments|suggestions|findings|notes|nits)\b/i.test(rest);
  if (rest && !/^(?:[.!:;,—–([]|-)/.test(rest)) {
    if (!withNotes && !explicit) return null;
    // "Verdict: Approve the deployment" is prose, not a verdict.
    if (explicit && !withNotes && !/^to\b/i.test(rest)) return null;
  }
  const tail = rest.replace(/^[.\s:—–,-]+/, "");
  if (/^(?:or|або|pending|only if|if|unless|after|once|not)\b/i.test(tail)) return null;
  const v = m[1].toLowerCase();
  return /^(?:approve|approved|схвалено)$/.test(v) ? "Approve" : "Request changes";
}

function heading(line) {
  return plain(line).replace(/^[-+]\s+/, "");
}
function isBlockerHeading(line) {
  return /^(?:blockers?|blocking issues|блокери|блокуючі зауваження|блокуючі проблеми)\s*(?:\(\d+\))?\s*(?:[:—–]|$)/i.test(heading(line));
}
function isFindingHeading(line) {
  return isBlockerHeading(line) || /^(?:non[- ]?blocking|findings)\b/i.test(heading(line));
}
function isNone(p) {
  return /^(?:none|no blockers|no blocking issues|немає|відсутні|n\/a|[-—])\.?$/i.test(String(p).trim());
}
const stripBullet = (l) => l.replace(/^(?:[-*+]|\d+[.)])\s+/, "");

export function extractReviewBlockers(report) {
  const out = [];
  let inside = false;
  let sawNone = false;
  for (const raw of String(report || "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (isBlockerHeading(line)) {
      if (inside && out.length) break;
      inside = true;
      const rest = heading(line).replace(/^(?:blockers?|blocking issues|блокери|блокуючі зауваження|блокуючі проблеми)\s*(?:\(\d+\))?\s*(?:[:—–]\s*)?/i, "").trim();
      if (rest && !isNone(rest)) out.push(rest);
      continue;
    }
    if (!inside) continue;
    const priority = /^\[?P[0-4]\]?(?:\b|\s)/.test(plain(stripBullet(line)));
    if (priority) { out.push(stripBullet(line)); continue; }
    if (/^#{1,6}\s/.test(line) || /^(?:non[- ]?blocking|optional|suggestions?|checks|summary|неблокуюч\S*)\s*(?:findings|issues|comments)?\s*:?$/i.test(plain(line)) || /^(?:non[- ]?blocking|optional)\s*:/i.test(plain(line))) break;
    const item = stripBullet(line);
    if (isNone(plain(item))) { sawNone = true; continue; }
    const bullet = /^(?:[-*+]|\d+[.)])\s+/.test(line);
    // A following plain line continues the previous blocker. A new bullet starts another.
    if (out.length && !bullet) out[out.length - 1] += " " + line;
    else out.push(item);
  }
  if (!out.length && !sawNone) {
    for (const raw of String(report || "").split("\n")) {
      if (/^(?:checks|summary)\b/i.test(plain(raw)) && /^\s*(?:#{1,6}|\*\*)/.test(raw)) break;
      if (/non[- ]?blocking/i.test(raw) && /^\s*(?:#{1,6}|\*\*)/.test(raw) && !/P[01]\b/.test(raw)) break;
      const item = stripBullet(raw.trim());
      if (/^\[?P[01]\]?(?:\b|\s)/.test(plain(item))) out.push(item);
    }
  }
  return [...new Set(out)];
}

export function extractReview(text) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n").flatMap((l) => {
    if (isNoise(l)) return [l];
    // Streamed messages can be concatenated: "...can come back.Request changes".
    const m = GLUED.exec(l);
    return m ? [l.slice(0, m.index + 1), m[2]] : [l];
  });

  const found = [];
  let fence = null;
  let underVerdict = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (isNoise(l)) continue;
    const f = /^\s*(\x60{3,}|~{3,})/.exec(l);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (fence === f[1][0]) fence = null;
      underVerdict = false;
      continue;
    }
    if (fence || !l.trim()) continue;
    if (LABEL.test(plain(l))) { underVerdict = true; continue; }
    const verdict = parseLine(l, underVerdict);
    underVerdict = false;
    if (verdict) found.push({ index: i, verdict, heading: isHeadingLine(l) });
  }
  // A bare section heading such as "## Request changes" must not replace an earlier explicit verdict.
  const explicitFound = found.filter((f) => !f.heading);
  const chosen = explicitFound.length ? explicitFound : found;
  if (!chosen.length) return null;

  const verdictAt = new Set(chosen.map((f) => f.index));
  const first = String(lines.find((l) => l.trim() && !isNoise(l)) || "").trim();
  const build = (k) => {
    const { index, verdict } = chosen[k];
    const p = plain(lines[index]);
    const at = new RegExp(VERDICT, "i").exec(p);
    const rest = at ? p.slice(at.index + at[0].length).replace(/^[\s.:;—–,-]+/, "").trim() : "";
    const out = [verdict];
    if (rest) out.push("", rest);
    const end = chosen[k + 1]?.index ?? lines.length;
    for (let i = index + 1; i < end; i++) {
      const l = lines[i];
      if (isNoise(l) || verdictAt.has(i) || (isHeadingLine(l) && found.some((f) => f.index === i))) break;
      if (first.length > 20 && l.trim() === first) break;
      if (LABEL.test(plain(l)) && lines.slice(i + 1).findIndex((x) => x.trim()) >= 0) {
        const next = i + 1 + lines.slice(i + 1).findIndex((x) => x.trim());
        if (verdictAt.has(next)) break;
      }
      out.push(l);
    }
    if (!out.slice(1).some(isFindingHeading)) {
      const from = k > 0 ? chosen[k - 1].index + 1 : 0;
      const before = lines.slice(from, index);
      const start = before.findIndex(isFindingHeading);
      if (start >= 0 && !k) {
        out.push("", ...before.slice(start).filter((l) => !isNoise(l) && !LABEL.test(plain(l))));
      }
    }
    const report = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    return { verdict, report: clip(report, 40000), blockers: extractReviewBlockers(report) };
  };

  // Use the final explicit verdict; if its duplicate lost the findings, use the preceding copy.
  const last = chosen.length - 1;
  const result = build(last);
  if (!result.blockers.length && result.verdict === "Request changes") {
    for (let k = last - 1; k >= 0 && chosen[k].verdict === result.verdict; k--) {
      const prev = build(k);
      if (prev.blockers.length) return prev;
    }
  }
  return result;
}

export function compactReview(review, max = 2400) {
  if (!review) return "";
  const blockers = review.blockers.slice(0, 8);
  const per = Math.max(80, Math.floor((max - 200) / Math.max(1, blockers.length)));
  const parts = ["Reviewer verdict: " + review.verdict + "."];
  for (const b of blockers) parts.push("Blocker: " + clip(one(b), per));
  if (review.blockers.length > blockers.length) parts.push("(more blockers in the worker report)");
  const rest = review.report.split("\n").slice(1).join(" ").trim();
  if (!blockers.length && rest) parts.push(clip(one(rest), Math.max(0, max - parts[0].length - 1)));
  return clip(parts.join(" "), max);
}

// The opening line of a mission goal declares a report-only audit, e.g. "Weekly REPORT ONLY audit of ...".
export function isReportOnlyAudit(m) {
  if (!m || m.reviewOnly === true) return false;
  const first = String(m.goal || "").trim().split(/\r?\n/, 1)[0];
  return /\breport[- ]only\b/i.test(first) && /\baudit\b/i.test(first);
}

export function auditReportOf(m) {
  const done = new Set(["succeeded", "completed", "done"]);
  const reports = (m?.workers || []).filter((w) => done.has(w.status)).map((w) => ({
    w,
    text: String(w.output || "").replace(/\r\n?/g, "\n").split("\n").filter((l) => !isNoise(l)).join("\n").trim(),
  })).filter((x) => x.text);
  if (!reports.length) return null;
  return {
    workerId: reports[reports.length - 1].w.id,
    report: reports.length === 1
      ? reports[0].text
      : reports.map((x) => "# " + (x.w.title || x.w.id) + "\n\n" + x.text).join("\n\n"),
  };
}

export function auditExcerpt(report, max = 1200) {
  const text = String(report || "").trim();
  if (text.length <= max) return { text, truncated: false };
  let cut = text.slice(0, Math.max(0, max - 1));
  const nl = cut.lastIndexOf("\n");
  if (nl > max / 2) cut = cut.slice(0, nl);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return { text: cut.trimEnd() + "…", truncated: true };
}

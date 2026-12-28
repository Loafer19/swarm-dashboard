// Shared tail and PR helpers for local, remote, and task detail payloads.
// Tails stay capped so a snapshot or a mission view cannot grow without bound.

export const TAIL_LINES = 200;
export const TAIL_BYTES = 32 * 1024;

const PR_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/gi;

export function capTail(lines) {
  const list = Array.isArray(lines) ? lines.filter((line) => line != null) : [];
  let kept = list.slice(-TAIL_LINES);
  let text = kept.join("\n");
  if (Buffer.byteLength(text) <= TAIL_BYTES) return text;
  while (kept.length > 1 && Buffer.byteLength(kept.join("\n")) > TAIL_BYTES) kept.shift();
  text = kept.join("\n");
  if (Buffer.byteLength(text) > TAIL_BYTES) {
    text = text.slice(-TAIL_BYTES);
    const nl = text.indexOf("\n");
    if (nl >= 0) text = text.slice(nl + 1);
  }
  return text;
}

export function tailsFromRows(rows) {
  const out = [];
  const err = [];
  for (const row of rows || []) {
    const text = String(row?.message ?? row?.line ?? "");
    if (!text) continue;
    const stream = row?.stream === "stderr" || row?.type === "stderr" ? "stderr" : "stdout";
    (stream === "stderr" ? err : out).push(text);
  }
  return { stdoutTail: capTail(out), stderrTail: capTail(err) };
}

// Last GitHub pull URL in the supplied texts. Earlier sources lose to later ones.
export function detectPrUrl(...texts) {
  let found = null;
  for (const text of texts) {
    if (!text) continue;
    const matches = String(text).match(PR_URL_RE);
    if (matches && matches.length) found = matches[matches.length - 1];
  }
  return found;
}

// git diff --stat text. The structured diffSummary object is left intact for
// file-lock detection and the existing worktree card.
export function diffStatOf(summary) {
  if (summary == null) return null;
  if (typeof summary === "string") {
    const text = summary.trim();
    return text ? summary : null;
  }
  if (typeof summary !== "object") return null;
  const stat = summary.diffStat;
  if (typeof stat !== "string" || !stat.trim()) return null;
  return stat;
}

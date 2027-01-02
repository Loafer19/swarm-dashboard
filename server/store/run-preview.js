// Shared tail and PR helpers for local, remote, and task detail payloads.
// Tails stay capped so a snapshot or a mission view cannot grow without bound.

export const TAIL_LINES = 200;
export const TAIL_BYTES = 32 * 1024;

const PR_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/gi;
const GH_PR_CMD_RE = /\bgh\s+pr\s+create\b/i;
const TRUNCATED_JSON_RE = /"(?:type|tool_call|tool_result|readToolCall|shellToolCall|grepToolCall|editToolCall|writeToolCall|content|stdout|aggregated_output)"\s*:/;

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

function shellCmdFromObject(obj) {
  if (!obj || typeof obj !== "object") return "";
  const bags = [
    obj.tool_call?.shellToolCall?.args,
    obj.tool_call?.shell?.args,
    obj.tool_call?.function?.arguments,
    obj.tool_call?.bash?.args,
    obj.item,
    obj.input,
    obj.args,
  ];
  for (const bag of bags) {
    if (!bag) continue;
    if (typeof bag === "string") {
      try {
        const parsed = JSON.parse(bag);
        if (typeof parsed?.command === "string") return parsed.command;
        if (typeof parsed?.cmd === "string") return parsed.cmd;
      } catch {
        if (GH_PR_CMD_RE.test(bag)) return bag;
      }
      continue;
    }
    if (typeof bag === "object") {
      const cmd = bag.command ?? bag.cmd ?? (Array.isArray(bag.argv) ? bag.argv.join(" ") : "");
      if (typeof cmd === "string" && cmd.trim()) return cmd;
    }
  }
  return "";
}

function extractSafeJsonText(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const type = String(obj.type || "").toLowerCase();
  // Never scan file-read / search / tool_result payloads (e.g. reading CHANGELOG.md or git log).
  if (type === "tool_result") return "";
  if (type === "user") {
    const content = obj.message?.content ?? obj.content;
    if (Array.isArray(content) && content.some((b) => b && b.type === "tool_result")) return "";
    return "";
  }
  if (type === "tool_call") {
    const tc = obj.tool_call && typeof obj.tool_call === "object" ? obj.tool_call : null;
    if (tc) {
      const hasShell = Boolean(tc.shellToolCall || tc.shell || tc.bash);
      if (!hasShell) return "";
      const cmd = shellCmdFromObject(obj);
      if (!GH_PR_CMD_RE.test(cmd)) return "";
      const out = tc.shellToolCall?.result?.success?.stdout
        ?? tc.shell?.result?.success?.stdout
        ?? tc.bash?.result?.success?.stdout
        ?? "";
      return typeof out === "string" ? out : "";
    }
    const cmd = shellCmdFromObject(obj);
    return GH_PR_CMD_RE.test(cmd) ? JSON.stringify(obj.result ?? "") : "";
  }
  if ((type === "item.completed" || type === "item.updated" || type === "item.started") && obj.item && typeof obj.item === "object") {
    const itemType = String(obj.item.type || "").toLowerCase();
    if (itemType === "command_execution") {
      const cmd = String(obj.item.command || "");
      return GH_PR_CMD_RE.test(cmd) ? String(obj.item.aggregated_output || obj.item.output || "") : "";
    }
    if (itemType === "agent_message" || itemType === "message") {
      return String(obj.item.text || "");
    }
    return "";
  }
  if (type === "assistant" || type === "message" || type === "agent_message") {
    const blocks = obj.message?.content ?? obj.content;
    if (Array.isArray(blocks)) {
      return blocks.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
    }
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.delta === "string") return obj.delta;
    if (typeof obj.message === "string") return obj.message;
    return "";
  }
  if (type === "result" || type === "done") {
    return typeof obj.result === "string" ? obj.result : "";
  }
  return null;
}

// Strip stream-json tool outputs (file reads, grep, non-gh-pr shell output) so reading
// CHANGELOG.md or git log never stamps an old PR URL onto a running worker.
export function stripToolOutputLines(text) {
  if (!text) return "";
  const lines = String(text).split("\n");
  const kept = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        const safe = extractSafeJsonText(parsed);
        if (safe !== null) {
          if (safe) kept.push(safe);
          continue;
        }
      } catch {
        // Truncated or malformed JSON object; drop it rather than scanning raw payload text.
        continue;
      }
    } else if (trimmed.startsWith("{") || trimmed.endsWith("}") || TRUNCATED_JSON_RE.test(trimmed)) {
      // Mid-JSON fragment produced when capTail slices an oversized (>32KB) stream-json line.
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

// Last GitHub pull URL in the supplied texts. Earlier sources lose to later ones.
export function detectPrUrl(...texts) {
  let found = null;
  for (const text of texts) {
    if (!text) continue;
    const cleaned = stripToolOutputLines(text);
    if (!cleaned) continue;
    const matches = cleaned.match(PR_URL_RE);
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

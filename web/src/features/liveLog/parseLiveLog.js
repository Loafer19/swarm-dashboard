// Pure live-log parser. No DOM and no server imports.
//
// parseLiveLogEvents(events) folds a batch into rows.
// reduceLiveLogEvent(rows, event) folds one event and does not mutate `rows`.
//
// Accepts grok --output-format stream-json (tool_call started/completed with
// readToolCall, shellToolCall, shell, or function), grok streaming-json,
// claude/codex stream-json, and dashboard log envelopes
// { payload, message, at, level, stream }.

const ICONS = new Set(["read", "shell", "search", "edit", "write", "glob", "message", "think", "error", "tool"]);
const STATUSES = new Set(["running", "ok", "error"]);
const META_KEYS = new Set([
  "startedAtMs", "completedAtMs", "toolCallId", "tool_call_id", "id", "call_id", "callId", "type", "subtype",
]);
const DROP_TYPES = new Set([
  "system", "init", "session", "status", "usage", "retry", "plan", "available_commands",
  "thread.started", "turn.started", "turn.completed", "session.started", "max_turns_reached",
]);
const PATH_KEYS = ["path", "file_path", "filePath", "target_file", "targetFile", "file"];
const OUTPUT_CAP = 20000;

function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value;
}

function cap(value) {
  const text = String(value || "");
  return text.length > OUTPUT_CAP ? text.slice(0, OUTPUT_CAP) + "…" : text;
}

function clipOutput(value, trimEnd) {
  let text = String(value ?? "");
  if (trimEnd) text = text.replace(/\s+$/g, "");
  if (trimEnd && !text.trim()) return "";
  return cap(text);
}

function oneLine(value, max = 240) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function isMarkerText(value) {
  return /^(?:started|completed)$/i.test(String(value ?? "").trim());
}

function looksLikeJson(value) {
  const text = String(value ?? "").trim();
  return text.startsWith("{") || text.startsWith("[");
}

function parseJsonObject(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(text);
    return record(parsed);
  } catch {
    return null;
  }
}

function cloneRaw(value) {
  if (value == null || typeof value !== "object") return value ?? null;
  try { return JSON.parse(JSON.stringify(value)); }
  catch { return null; }
}

function msNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function isoFromMs(ms) {
  if (ms == null) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function eventTime(stream, envelope) {
  if (envelope && typeof envelope.at === "string" && envelope.at.trim()) return envelope.at.trim();
  if (stream && typeof stream.timestamp === "string" && stream.timestamp.trim()) return stream.timestamp.trim();
  const ms = stream ? msNumber(stream.timestamp_ms ?? stream.timestampMs) : null;
  return isoFromMs(ms);
}

function diffMs(start, end) {
  if (!start || !end) return null;
  const a = Date.parse(start);
  const b = Date.parse(end);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return b - a;
}

function firstString(obj, keys) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function firstInt(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    const n = msNumber(obj[key]);
    if (n == null || !Number.isInteger(n) || n < 0 || n > 1_000_000_000) continue;
    return n;
  }
  return null;
}

function isByteArray(v) {
  return Array.isArray(v) && v.length > 0 && v.every((b) => Number.isInteger(b) && b >= 0 && b <= 255);
}

function textOf(value, depth = 0) {
  if (value == null || depth > 6) return "";
  if (record(value) && (isByteArray(value.stdout) || isByteArray(value.stderr))) {
    return [value.stdout, value.stderr].map((v) => isByteArray(v) ? new TextDecoder().decode(Uint8Array.from(v)) : typeof v === "string" ? v : "").filter(Boolean).join(String.fromCharCode(10));
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return "";
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === "object" && (item.type === "image" || item.type === "image_url")) return "";
      return textOf(item, depth + 1);
    }).filter((part) => part && part.trim()).join("\n");
  }
  if (typeof value !== "object") return "";
  if (typeof value.stdout === "string" || typeof value.stderr === "string") {
    const parts = [];
    if (typeof value.stdout === "string" && value.stdout) parts.push(value.stdout);
    if (typeof value.stderr === "string" && value.stderr) parts.push(value.stderr);
    if (parts.length) return parts.join("\n");
  }
  for (const key of ["text", "thinking", "message", "output", "content", "error", "errorMessage", "data"]) {
    if (value[key] == null) continue;
    if (key === "data" && typeof value[key] !== "string") continue;
    const text = textOf(value[key], depth + 1);
    if (text.trim()) return text;
  }
  return "";
}

function makeRow(fields) {
  const icon = ICONS.has(fields.icon) ? fields.icon : "tool";
  const status = STATUSES.has(fields.status) ? fields.status : null;
  const duration = typeof fields.durationMs === "number" && Number.isFinite(fields.durationMs) && fields.durationMs >= 0
    ? Math.round(fields.durationMs)
    : null;
  return {
    id: String(fields.id || "row").slice(0, 160),
    kind: fields.kind,
    icon,
    toolName: fields.toolName ? String(fields.toolName).slice(0, 40) : null,
    argsSummary: oneLine(fields.argsSummary || ""),
    status,
    durationMs: duration,
    timestamp: fields.timestamp || null,
    output: cap(fields.output || ""),
    raw: cloneRaw(fields.raw),
  };
}

function iconForName(name) {
  const n = String(name || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!n) return "tool";
  if (n.includes("shell") || n === "bash" || n === "execute" || n === "terminal" || n === "command" || n === "commandexecution") return "shell";
  if (n === "read" || n === "readfile" || n.includes("readtool") || n === "cat" || n === "view") return "read";
  if (n.includes("grep") || n.includes("search") || n === "rg" || n === "webfetch" || n === "websearch") return "search";
  if (n.includes("strreplace") || n === "edit" || n.includes("edittool") || n === "applypatch" || n === "patch" || n === "editnotebook") return "edit";
  if (n === "write" || n === "writefile" || n.includes("writetool")) return "write";
  if (n === "glob" || n === "ls" || n.includes("globtool") || n === "listdir") return "glob";
  return "tool";
}

function iconForKind(kind) {
  if (kind === "read") return "read";
  if (kind === "execute" || kind === "shell") return "shell";
  if (kind === "search") return "search";
  if (kind === "edit") return "edit";
  if (kind === "write") return "write";
  return "tool";
}

function prettyName(name) {
  const text = String(name || "").trim();
  if (!text) return null;
  if (/ToolCall$/i.test(text)) {
    const icon = iconForName(text);
    return { read: "Read", shell: "Shell", search: "Search", edit: "Edit", write: "Write", glob: "Glob" }[icon] || "tool";
  }
  const alias = {
    read_file: "Read",
    shell_command: "Shell",
    execute_command: "Shell",
    write_file: "Write",
    search_files: "Search",
  };
  const key = text.toLowerCase().replace(/[\s-]+/g, "_");
  if (alias[key]) return alias[key];
  return text.slice(0, 40);
}

function commandText(value) {
  if (typeof value === "string") return oneLine(value);
  if (Array.isArray(value)) return oneLine(value.filter((part) => typeof part === "string").join(" "));
  return "";
}

function pathSummary(args) {
  const path = firstString(args, PATH_KEYS);
  if (!path) return "";
  const start = firstInt(args, ["start_line", "startLine", "offset"]);
  const end = firstInt(args, ["end_line", "endLine"]);
  const limit = firstInt(args, ["limit", "line_count", "lineCount"]);
  if (start != null && end != null) return start === end ? `${path}:${start}` : `${path}:${start}-${end}`;
  if (start != null && limit != null && limit > 0) {
    const last = start + limit - 1;
    return last === start ? `${path}:${start}` : `${path}:${start}-${last}`;
  }
  if (start != null) return `${path}:${start}`;
  return path;
}

function shellCommand(args, result) {
  const bags = [args, result?.success, result?.failure, result?.spawnError];
  for (const bag of bags) {
    if (!bag || typeof bag !== "object") continue;
    const command = commandText(bag.command ?? bag.cmd ?? bag.argv);
    if (command) return command;
  }
  return "";
}

function summarize(icon, args, result) {
  if (icon === "shell") return shellCommand(args, result);
  const fromArgs = pathSummary(args);
  if (fromArgs) return fromArgs;
  const success = result && typeof result === "object" ? record(result.success) : null;
  if (success) {
    const path = firstString(success, PATH_KEYS);
    if (path) return path;
  }
  return "";
}

function argumentRecord(body) {
  if (!body || typeof body !== "object") return {};
  if (record(body.args)) return body.args;
  if (record(body.input)) return body.input;
  if (record(body.rawInput)) return body.rawInput;
  if (record(body.parameters)) return body.parameters;
  if (typeof body.arguments === "string") return parseJsonObject(body.arguments) || {};
  if (record(body.arguments)) return body.arguments;
  if (body.path || body.file_path || body.filePath || body.command || body.cmd) return body;
  return {};
}

function exitCodeOf(result) {
  if (!result || typeof result !== "object") return null;
  const failure = record(result.failure);
  const success = record(result.success);
  return msNumber(failure?.exitCode ?? failure?.exit_code ?? success?.exitCode ?? success?.exit_code ?? result.exitCode ?? result.exit_code);
}

function failedResult(result) {
  if (!result || typeof result !== "object") return false;
  if (result.failure || result.spawnError) return true;
  if (result.error != null && result.success == null) return true;
  if (result.is_error === true || result.isError === true) return true;
  if (result.status === "error" || result.status === "failed") return true;
  const code = exitCodeOf(result);
  return code != null && code !== 0;
}

function resultOutput(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (typeof result !== "object") return "";
  if (result.failure) {
    const text = textOf(result.failure);
    if (text.trim()) return text;
  }
  if (result.spawnError) {
    const text = textOf(result.spawnError);
    if (text.trim()) return text;
  }
  if (result.error != null) {
    const text = textOf(result.error);
    if (text.trim()) return text;
  }
  if (result.success != null) {
    const text = textOf(result.success);
    if (text.trim()) return text;
  }
  if (result.value != null) {
    const text = textOf(result.value);
    if (text.trim()) return text;
  }
  const direct = textOf(result);
  if (direct.trim()) return direct;
  const signal = firstString(record(result.failure) || result, ["signal"]);
  if (signal) return signal;
  const code = exitCodeOf(result);
  if (code != null && code !== 0) return "exit " + code;
  return "";
}

function durationFromToolCall(toolCall, startTs, endTs) {
  const startMs = msNumber(toolCall?.startedAtMs);
  const endMs = msNumber(toolCall?.completedAtMs);
  if (startMs != null && endMs != null && endMs >= startMs) return endMs - startMs;
  return diffMs(startTs, endTs);
}

function toolTimestamp(toolCall, stream, envelope) {
  const startMs = msNumber(toolCall?.startedAtMs);
  return isoFromMs(startMs) || eventTime(stream, envelope);
}

function contentBlocks(stream) {
  const message = record(stream.message);
  const content = message ? message.content : stream.content;
  return Array.isArray(content) ? content : null;
}

function isStream(obj) {
  return Boolean(obj && typeof obj === "object" && (obj.type || obj.subtype || obj.tool_call || obj.toolCall || obj.item));
}

// The server stores only the first 8000 characters of a large event. Close a
// truncated JSON prefix after the last complete value so the event still renders.
function recoverTruncatedStream(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text.startsWith("{") || text.length < 1000) return null;
  const Q = String.fromCharCode(34);
  const BS = String.fromCharCode(92);
  const stack = [];
  const cuts = [];
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  const remember = (end) => {
    cuts.push({ end, closers: stack.slice().reverse().map((c) => (c === "{" ? "}" : "]")).join("") });
    if (cuts.length > 200) cuts.shift();
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === BS) escaped = true;
      else if (c === Q) {
        inString = false;
        remember(i + 1);
      }
      continue;
    }
    if (c === Q) {
      inString = true;
      stringStart = i;
    } else if (c === "{" || c === "[") {
      stack.push(c);
      remember(i + 1);
    } else if (c === "}" || c === "]") {
      stack.pop();
      remember(i + 1);
    } else if (c === ",") {
      remember(i);
    }
  }
  // Include a partial final string, unless it is an object key.
  if (inString && text.length - stringStart > 1) {
    let end = text.length;
    if (escaped) end -= 1;
    let before = stringStart - 1;
    while (before >= 0 && text[before] === " ") before -= 1;
    if (text[before] === ":" || text[before] === "[" || text[before] === ",") {
      cuts.push({ end, closers: Q + stack.slice().reverse().map((c) => (c === "{" ? "}" : "]")).join("") });
    }
  }
  for (let i = cuts.length - 1, tries = 0; i >= 0 && tries < 40; i--, tries++) {
    let prefix = text.slice(0, cuts[i].end).trimEnd();
    if (prefix.endsWith(",")) prefix = prefix.slice(0, -1);
    try {
      const parsed = JSON.parse(prefix + cuts[i].closers);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && isStream(parsed)) return parsed;
    } catch { /* try an earlier cut */ }
  }
  return null;
}

function unpack(event) {
  if (typeof event === "string") {
    const trimmed = event.trim();
    if (!trimmed || isMarkerText(trimmed)) return null;
    const parsed = parseJsonObject(trimmed) || recoverTruncatedStream(trimmed);
    if (parsed && isStream(parsed)) return { stream: parsed, envelope: null };
    if (looksLikeJson(trimmed)) return null;
    return { stream: { type: "text", data: event }, envelope: null };
  }
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  const envelopeLike = event.payload != null || event.seq != null || event.runId != null || event.level != null
    || event.stream === "stdout" || event.stream === "stderr" || typeof event.at === "string";
  if (envelopeLike) {
    const payload = record(event.payload);
    if (payload && isStream(payload)) return { stream: payload, envelope: event };
    const parsed = parseJsonObject(event.message) || (payload ? null : recoverTruncatedStream(event.message));
    if (parsed && isStream(parsed)) return { stream: parsed, envelope: event };
    if (typeof event.message === "string" && looksLikeJson(event.message) && !payload) return null;
    return { stream: null, envelope: event };
  }
  if (record(event.msg) && !event.type) return { stream: event, envelope: null };
  if (isStream(event)) return { stream: event, envelope: null };
  return null;
}

function findTool(rows, id) {
  if (!id) return -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].kind === "tool" && rows[i].id === id) return i;
  }
  return -1;
}

function findOpenTool(rows, toolName) {
  if (!toolName) return -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.kind === "tool" && row.status === "running" && row.toolName === toolName) return i;
  }
  return -1;
}

function textId(ctx, kind, explicit) {
  if (explicit) {
    const id = String(explicit).slice(0, 120);
    if (id && !ctx.rows.some((row) => row.id === id)) return id;
  }
  return `${kind}:${ctx.rows.length}`;
}

function pushRow(ctx, row) {
  ctx.rows.push(row);
  ctx.changed = true;
}

function replaceRow(ctx, index, row) {
  ctx.rows[index] = row;
  ctx.changed = true;
}

function finishStream(ctx) {
  const last = ctx.rows[ctx.rows.length - 1];
  if (!last) return;
  if ((last.kind === "message" || last.kind === "thinking") && last.status === "running") {
    replaceRow(ctx, ctx.rows.length - 1, { ...last, status: null, output: clipOutput(last.output, true) });
  }
}

function appendChunk(ctx, kind, text, meta) {
  const piece = String(text ?? "");
  if (!piece) return;
  const last = ctx.rows[ctx.rows.length - 1];
  if (last && last.kind === kind && last.status === "running") {
    replaceRow(ctx, ctx.rows.length - 1, makeRow({
      ...last,
      output: clipOutput(mergeText(last.output, piece), false),
      status: "running",
      timestamp: last.timestamp || meta.timestamp || null,
      raw: meta.raw,
    }));
    return;
  }
  if (!piece.trim() || isMarkerText(piece)) return;
  finishStream(ctx);
  pushRow(ctx, makeRow({
    id: textId(ctx, kind, meta.id),
    kind,
    icon: kind === "thinking" ? "think" : "message",
    toolName: null,
    argsSummary: "",
    status: "running",
    timestamp: meta.timestamp || null,
    output: clipOutput(piece, false),
    raw: meta.raw,
  }));
}

function mergeText(prev, next) {
  const a = String(prev || "");
  const b = String(next || "");
  if (!a) return b;
  if (!b) return a;
  if (b.startsWith(a) || a === b) return b;
  if (a.startsWith(b)) return a;
  return a + b;
}

function pushText(ctx, kind, text, meta) {
  const piece = String(text ?? "");
  const blank = !piece.trim() || isMarkerText(piece);
  const last = ctx.rows[ctx.rows.length - 1];
  if (last && last.kind === kind && last.status === "running") {
    replaceRow(ctx, ctx.rows.length - 1, makeRow({
      ...last,
      output: clipOutput(blank ? last.output : mergeText(last.output, piece), true),
      status: kind === "error" ? "error" : null,
      timestamp: last.timestamp || meta.timestamp || null,
      raw: blank ? last.raw : meta.raw,
    }));
    return;
  }
  if (blank) {
    finishStream(ctx);
    return;
  }
  if (last && last.kind === kind && last.output.trim() === piece.trim()) return;
  finishStream(ctx);
  pushRow(ctx, makeRow({
    id: textId(ctx, kind, meta.id),
    kind,
    icon: kind === "thinking" ? "think" : kind === "error" ? "error" : "message",
    toolName: null,
    argsSummary: "",
    status: kind === "error" ? "error" : null,
    timestamp: meta.timestamp || null,
    output: clipOutput(piece, true),
    raw: meta.raw,
  }));
}

function upsertTool(ctx, spec) {
  finishStream(ctx);
  const id = spec.id || "";
  let idx = id ? findTool(ctx.rows, id) : -1;
  if (idx < 0 && spec.status !== "running") idx = findOpenTool(ctx.rows, spec.toolName);
  if (idx >= 0) {
    const prev = ctx.rows[idx];
    if (prev.status !== "running" && spec.status === "running") {
      replaceRow(ctx, idx, makeRow({
        ...prev,
        argsSummary: prev.argsSummary || spec.argsSummary || "",
        raw: prev.raw,
      }));
      return;
    }
    const status = spec.status || prev.status;
    const durationMs = status === "running"
      ? prev.durationMs
      : (spec.durationMs != null ? spec.durationMs : (diffMs(prev.timestamp, spec.timestamp) ?? prev.durationMs));
    const icon = spec.icon && spec.icon !== "tool" ? spec.icon : (prev.icon || spec.icon || "tool");
    replaceRow(ctx, idx, makeRow({
      id: prev.id,
      kind: "tool",
      icon,
      toolName: prev.toolName || spec.toolName || null,
      argsSummary: spec.argsSummary || prev.argsSummary || "",
      status,
      durationMs,
      timestamp: prev.timestamp || spec.timestamp || null,
      output: spec.output ? clipOutput(spec.output, true) : prev.output,
      raw: spec.raw,
    }));
    return;
  }
  if (!spec.toolName && !spec.argsSummary && !spec.output) return;
  pushRow(ctx, makeRow({
    id: id || `tool:${spec.toolName || "tool"}:${ctx.rows.length}`,
    kind: "tool",
    icon: spec.icon || "tool",
    toolName: spec.toolName || null,
    argsSummary: spec.argsSummary || "",
    status: spec.status || "running",
    durationMs: spec.status === "running" ? null : (spec.durationMs ?? null),
    timestamp: spec.timestamp || null,
    output: clipOutput(spec.output || "", true),
    raw: spec.raw,
  }));
}

function describeCall(toolCall) {
  if (!toolCall) return null;
  const keys = Object.keys(toolCall).filter((key) => !META_KEYS.has(key) && toolCall[key] && typeof toolCall[key] === "object");
  if (!keys.length) return null;
  const preferred = ["readToolCall", "shellToolCall", "shell", "bashToolCall", "function"];
  const key = preferred.find((name) => keys.includes(name)) || keys[0];
  const body = toolCall[key];
  if (key === "function") {
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : "";
    if (!name && !body.result) return null;
    const icon = iconForName(name);
    return {
      icon,
      toolName: prettyName(name),
      args: argumentRecord(body),
      result: body.result,
    };
  }
  const icon = iconForName(key);
  const toolName = key === "shell" || key === "shellToolCall" || key === "bashToolCall"
    ? "Shell"
    : (prettyName(key) || prettyName(body.name));
  return { icon, toolName, args: argumentRecord(body), result: body.result };
}

function grokStatus(subtype, result) {
  if (subtype === "started" || subtype === "delta" || subtype === "partial" || subtype === "in_progress") return "running";
  if (subtype === "failed" || subtype === "error") return "error";
  if (result && failedResult(result)) return "error";
  if (subtype === "completed" || result) return "ok";
  return "running";
}

function applyGrokTool(ctx, stream, envelope, raw) {
  const subtype = String(stream.subtype || "").toLowerCase();
  const toolCall = record(stream.tool_call) || record(stream.toolCall);
  const described = describeCall(toolCall);
  const id = firstString(stream, ["call_id", "callId", "tool_call_id", "toolCallId"]);
  if (!described) {
    if (!id) return;
    const idx = findTool(ctx.rows, id);
    if (idx < 0 || subtype === "started" || subtype === "delta" || subtype === "partial") return;
    const prev = ctx.rows[idx];
    replaceRow(ctx, idx, makeRow({
      ...prev,
      status: subtype === "failed" || subtype === "error" ? "error" : (prev.status === "running" ? "ok" : prev.status),
      durationMs: prev.durationMs ?? durationFromToolCall(toolCall, prev.timestamp, eventTime(stream, envelope)),
      raw,
    }));
    return;
  }
  const status = grokStatus(subtype, described.result);
  upsertTool(ctx, {
    id,
    toolName: described.toolName,
    icon: described.icon,
    argsSummary: summarize(described.icon, described.args, described.result),
    status,
    output: described.result ? resultOutput(described.result) : "",
    timestamp: toolTimestamp(toolCall, stream, envelope),
    durationMs: status === "running" ? null : durationFromToolCall(toolCall, null, null),
    raw,
  });
}

function acpStatus(stream) {
  const status = String(stream.status || "").toLowerCase();
  if (!status && stream.rawOutput != null) return failedResult(stream.rawOutput) ? "error" : "ok";
  if (status === "failed" || status === "error" || status === "cancelled" || status === "canceled") return "error";
  if (status === "completed" || status === "ok" || status === "success") return failedResult(stream.rawOutput) ? "error" : "ok";
  return "running";
}

function applyAcpTool(ctx, stream, envelope, raw) {
  const id = firstString(stream, ["toolCallId", "tool_call_id", "call_id", "callId"]);
  const name = firstString(stream, ["toolName", "tool_name", "title"]);
  const kind = String(stream.kind || "").toLowerCase();
  const icon = iconForName(name) !== "tool" ? iconForName(name) : iconForKind(kind);
  const args = record(stream.rawInput) || record(stream.input) || {};
  const output = resultOutput(stream.rawOutput) || textOf(stream.content);
  if (!id && !name && !output) return;
  upsertTool(ctx, {
    id,
    toolName: prettyName(name),
    icon,
    argsSummary: summarize(icon, args, null),
    status: acpStatus(stream),
    output,
    timestamp: eventTime(stream, envelope),
    durationMs: null,
    raw,
  });
}

function searchHits(block) {
  const content = block?.content;
  const list = Array.isArray(content) ? content : (Array.isArray(content?.content) ? content.content : []);
  const titles = list.map((hit) => {
    if (!hit || typeof hit !== "object" || hit.type === "image") return "";
    return firstString(hit, ["title", "url"]);
  }).filter(Boolean);
  if (titles.length) return titles.join("\n");
  return textOf(content);
}

function applyBlocks(ctx, blocks, meta, toolsOnly) {
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const type = String(block.type || "").toLowerCase();
    if (type === "text") {
      if (!toolsOnly) pushText(ctx, "message", textOf(block), meta);
      continue;
    }
    if (type === "thinking" || type === "reasoning") {
      if (!toolsOnly) pushText(ctx, "thinking", textOf(block.thinking ?? block.text ?? block), { ...meta, id: null });
      continue;
    }
    if (type === "tool_use" || type === "tool_call" || type === "server_tool_use") {
      const name = firstString(block, ["name", "tool_name", "toolName"]) || "tool";
      const args = record(block.input) || record(block.arguments) || {};
      const icon = iconForName(name);
      upsertTool(ctx, {
        id: firstString(block, ["id", "tool_use_id", "toolUseId"]),
        toolName: prettyName(name),
        icon,
        argsSummary: summarize(icon, args, null),
        status: "running",
        output: "",
        timestamp: meta.timestamp,
        durationMs: null,
        raw: meta.raw,
      });
      continue;
    }
    if (type === "tool_result" || type === "web_search_tool_result") {
      const failed = block.is_error === true || block.isError === true;
      const output = type === "web_search_tool_result"
        ? searchHits(block)
        : (textOf(block.content ?? block.output) || "");
      upsertTool(ctx, {
        id: firstString(block, ["tool_use_id", "toolUseId", "id"]),
        toolName: null,
        icon: "tool",
        argsSummary: "",
        status: failed ? "error" : "ok",
        output,
        timestamp: meta.timestamp,
        durationMs: null,
        raw: meta.raw,
      });
    }
  }
}

function errorList(stream) {
  if (!Array.isArray(stream.errors)) return "";
  return stream.errors.map((item) => (typeof item === "string" ? item : textOf(item))).filter((item) => item && item.trim()).join("\n");
}

function applyCodexItem(ctx, stream, envelope, raw) {
  const item = record(stream.item);
  if (!item) return;
  const itemType = String(item.type || "").toLowerCase();
  const phase = String(stream.type || "").toLowerCase();
  const started = phase === "item.started" || item.status === "in_progress"
    || (phase === "item.updated" && item.status !== "completed" && item.status !== "failed");
  const id = item.id ? String(item.id) : "";
  const meta = { timestamp: eventTime(stream, envelope), raw, id: id || null };
  if (itemType === "reasoning" || itemType === "thinking" || itemType === "agent_reasoning") {
    const text = typeof item.text === "string" ? item.text : textOf(item.text);
    if (id) mergeTagged(ctx, "thinking", id, text, started, meta);
    else if (started) appendChunk(ctx, "thinking", text, meta);
    else pushText(ctx, "thinking", text, meta);
    return;
  }
  if (itemType === "agent_message" || itemType === "message") {
    const text = typeof item.text === "string" ? item.text : textOf(item.message ?? item.text);
    if (id) mergeTagged(ctx, "message", id, text, started, meta);
    else pushText(ctx, "message", text, meta);
    return;
  }
  if (itemType === "error") {
    pushText(ctx, "error", textOf(item.message ?? item.text), meta);
    return;
  }
  if (itemType === "command_execution" || itemType === "command") {
    const code = msNumber(item.exit_code ?? item.exitCode);
    const status = started ? "running" : (item.status === "failed" || (code != null && code !== 0) ? "error" : "ok");
    upsertTool(ctx, {
      id,
      toolName: "Shell",
      icon: "shell",
      argsSummary: commandText(item.command),
      status,
      output: typeof item.aggregated_output === "string" ? item.aggregated_output : "",
      timestamp: meta.timestamp,
      durationMs: null,
      raw,
    });
    return;
  }
  if (itemType === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = [];
    let write = changes.length > 0;
    for (const change of changes) {
      const path = typeof change === "string" ? change : firstString(change, PATH_KEYS);
      if (path && paths.length < 3) paths.push(path);
      const kind = String(change?.kind || change?.type || "").toLowerCase();
      if (kind && kind !== "add" && kind !== "create" && kind !== "write") write = false;
    }
    upsertTool(ctx, {
      id,
      toolName: write ? "Write" : "Edit",
      icon: write ? "write" : "edit",
      argsSummary: oneLine(paths.join(", ")),
      status: started ? "running" : "ok",
      output: "",
      timestamp: meta.timestamp,
      durationMs: null,
      raw,
    });
    return;
  }
  if (itemType === "web_search" || itemType === "mcp_tool_call") {
    const name = itemType === "web_search" ? "web_search" : (firstString(item, ["tool", "name"]) || "tool");
    const args = record(item.arguments) || record(item.args) || {};
    const icon = iconForName(name);
    upsertTool(ctx, {
      id,
      toolName: prettyName(name),
      icon,
      argsSummary: summarize(icon, args, null),
      status: started ? "running" : (item.status === "failed" ? "error" : "ok"),
      output: textOf(item.result ?? item.output ?? item.text),
      timestamp: meta.timestamp,
      durationMs: null,
      raw,
    });
  }
}

function mergeTagged(ctx, kind, id, text, running, meta) {
  const idx = ctx.rows.findIndex((row) => row.id === id && row.kind === kind);
  const piece = String(text ?? "");
  if (idx >= 0) {
    const prev = ctx.rows[idx];
    replaceRow(ctx, idx, makeRow({
      ...prev,
      output: clipOutput(piece.trim() ? mergeText(prev.output, piece) : prev.output, !running),
      status: running ? "running" : null,
      timestamp: prev.timestamp || meta.timestamp || null,
      raw: piece.trim() ? meta.raw : prev.raw,
    }));
    return;
  }
  if (!piece.trim() || isMarkerText(piece)) return;
  finishStream(ctx);
  pushRow(ctx, makeRow({
    id,
    kind,
    icon: kind === "thinking" ? "think" : "message",
    toolName: null,
    argsSummary: "",
    status: running ? "running" : null,
    timestamp: meta.timestamp || null,
    output: clipOutput(piece, !running),
    raw: meta.raw,
  }));
}

function applyLegacyCodex(ctx, msg, envelope, raw, stream) {
  const type = String(msg.type || "").toLowerCase();
  const meta = { timestamp: eventTime(stream, envelope), raw };
  if (type === "agent_message") {
    pushText(ctx, "message", textOf(msg.message ?? msg.text), meta);
    return;
  }
  if (type === "agent_reasoning" || type === "reasoning") {
    pushText(ctx, "thinking", textOf(msg.text ?? msg.message), meta);
    return;
  }
  if (type === "error") {
    pushText(ctx, "error", textOf(msg.message ?? msg.error), meta);
    return;
  }
  if (type === "exec_command_begin" || type === "exec_command_end" || type === "exec_command_output_delta") {
    const id = firstString(msg, ["call_id", "callId"]);
    if (type === "exec_command_output_delta") {
      const idx = findTool(ctx.rows, id);
      if (idx >= 0 && typeof msg.chunk === "string" && msg.chunk) {
        const prev = ctx.rows[idx];
        replaceRow(ctx, idx, makeRow({ ...prev, output: clipOutput(prev.output + msg.chunk, false), raw }));
      }
      return;
    }
    const code = msNumber(msg.exit_code ?? msg.exitCode);
    const status = type === "exec_command_begin" ? "running" : (code != null && code !== 0 ? "error" : "ok");
    const output = textOf(msg.stdout) || textOf(msg.stderr) || "";
    upsertTool(ctx, {
      id,
      toolName: "Shell",
      icon: "shell",
      argsSummary: commandText(msg.command),
      status,
      output,
      timestamp: meta.timestamp,
      durationMs: null,
      raw,
    });
    return;
  }
  if (type === "task_complete") {
    const text = textOf(msg.last_agent_message ?? msg.message);
    if (!text.trim()) return;
    if (ctx.rows.some((row) => row.kind === "message" && row.output.trim() === text.trim())) return;
    pushText(ctx, "message", text, meta);
  }
}

function dashboardStatus(payload, envelope) {
  const status = String(payload.status || "").toLowerCase();
  const code = msNumber(payload.exitCode ?? payload.exit_code);
  if (status === "failed" || status === "error" || envelope.level === "error" || (code != null && code !== 0)) return "error";
  if (status === "started" || status === "running" || status === "in_progress" || String(envelope.type || "").includes("started")) return "running";
  return "ok";
}

function applyDashboard(ctx, envelope, raw) {
  const payload = record(envelope.payload);
  if (!payload || payload.type || payload.subtype || payload.tool_call || payload.toolCall || payload.item || payload.message) return false;
  const name = firstString(payload, ["tool", "toolName", "tool_name"]);
  const command = commandText(payload.command ?? payload.cmd);
  if (!name && !command) return false;
  const icon = iconForName(name || (command ? "shell" : ""));
  const message = typeof envelope.message === "string" ? envelope.message.trim() : "";
  const echoed = !message || message === command || message === `bash ${command}` || message === `${name} ${command}`.trim()
    || isMarkerText(message) || looksLikeJson(message);
  let output = echoed ? textOf(payload.stdout || payload.stderr || payload.output || payload.error) : message;
  const status = dashboardStatus(payload, envelope);
  if (!output && status === "error") {
    const code = msNumber(payload.exitCode ?? payload.exit_code);
    if (code != null && code !== 0) output = "exit " + code;
  }
  upsertTool(ctx, {
    id: firstString(payload, ["toolCallId", "tool_call_id", "callId", "call_id"]),
    toolName: prettyName(name || (icon === "shell" ? "Shell" : "tool")),
    icon,
    argsSummary: icon === "shell" || command ? command : (pathSummary(payload) || pathSummary(record(payload.input) || {})),
    status,
    output,
    timestamp: eventTime(null, envelope),
    durationMs: null,
    raw,
  });
  return true;
}

function applyPlain(ctx, envelope, raw) {
  if (!envelope) return;
  if (applyDashboard(ctx, envelope, raw)) return;
  const message = typeof envelope.message === "string" ? envelope.message : textOf(envelope.message);
  if (!message.trim() || isMarkerText(message) || looksLikeJson(message)) return;
  const type = String(envelope.type || "").toLowerCase();
  const failed = envelope.level === "error" || envelope.stream === "stderr" || type === "error" || type === "stderr";
  if (type === "result" && !failed && ctx.rows.some((row) => row.kind === "message")) return;
  pushText(ctx, failed ? "error" : "message", message, { timestamp: eventTime(null, envelope), raw, id: null });
}

function applyStream(ctx, stream, envelope, raw) {
  if (record(stream.msg) && !stream.type) {
    applyLegacyCodex(ctx, stream.msg, envelope, raw, stream);
    return;
  }
  const type = String(stream.type || stream.event || "").toLowerCase();
  const subtype = String(stream.subtype || "").toLowerCase();
  const meta = { timestamp: eventTime(stream, envelope), raw, id: stream.message?.id || null };
  if (DROP_TYPES.has(type) || type.startsWith("auto_compact")) {
    finishStream(ctx);
    return;
  }
  if (type === "tool_call" || type === "tool_call_update") {
    if (stream.tool_call || stream.toolCall || subtype) applyGrokTool(ctx, stream, envelope, raw);
    else applyAcpTool(ctx, stream, envelope, raw);
    return;
  }
  if (type === "item.started" || type === "item.completed" || type === "item.updated") {
    applyCodexItem(ctx, stream, envelope, raw);
    return;
  }
  if (type === "thinking" || type === "thought" || type === "reasoning" || type === "reasoning_delta") {
    const text = textOf(stream.text ?? stream.delta ?? stream.data ?? stream.thinking);
    if (subtype === "delta" || type === "thought" || type === "reasoning_delta") appendChunk(ctx, "thinking", text, meta);
    else pushText(ctx, "thinking", text, meta);
    return;
  }
  if (type === "text" || type === "message_delta") {
    appendChunk(ctx, "message", textOf(stream.data ?? stream.text ?? stream.delta), meta);
    return;
  }
  if (type === "stream_event") {
    const delta = record(stream.event)?.delta || record(stream.delta) || {};
    if (delta.type === "thinking_delta" || delta.type === "reasoning_delta") appendChunk(ctx, "thinking", textOf(delta.thinking ?? delta.text), meta);
    else if (delta.type === "text_delta") appendChunk(ctx, "message", textOf(delta.text), meta);
    return;
  }
  if (type === "user") {
    const blocks = contentBlocks(stream);
    if (blocks) applyBlocks(ctx, blocks, meta, true);
    return;
  }
  if (type === "assistant" || type === "message" || type === "agent_message") {
    if ((subtype === "delta" || subtype === "partial") && !contentBlocks(stream)) {
      appendChunk(ctx, "message", textOf(stream.text ?? stream.delta ?? stream.data), meta);
      return;
    }
    const blocks = contentBlocks(stream);
    if (blocks) {
      applyBlocks(ctx, blocks, meta, false);
      return;
    }
    const text = textOf(stream.text ?? stream.delta ?? stream.data ?? stream.message);
    if ((subtype === "started" || subtype === "completed") && !text.trim()) return;
    pushText(ctx, "message", text, meta);
    return;
  }
  if (type === "end") {
    finishStream(ctx);
    const text = textOf(stream.error);
    if (text.trim()) pushText(ctx, "error", text, meta);
    return;
  }
  if (type === "result" || type === "done") {
    finishStream(ctx);
    const failed = stream.is_error === true || stream.isError === true || subtype.startsWith("error");
    const text = textOf(stream.result ?? stream.error ?? stream.message) || errorList(stream);
    if (!text.trim()) return;
    // A grok success result repeats every assistant message joined together.
    if (!failed && ctx.rows.some((row) => row.kind === "message")) return;
    pushText(ctx, failed ? "error" : "message", text, meta);
    return;
  }
  if (type === "error" || type === "stderr") {
    const text = textOf(stream.message ?? stream.error ?? stream.text ?? stream.data) || errorList(stream);
    if (!text.trim() || isMarkerText(text) || looksLikeJson(text)) return;
    pushText(ctx, "error", text, meta);
    return;
  }
  if (type === "stdout") {
    const text = typeof stream.message === "string" ? stream.message : textOf(stream.text ?? stream.data);
    if (!text.trim() || isMarkerText(text) || looksLikeJson(text)) return;
    pushText(ctx, "message", text, meta);
  }
}

function apply(ctx, event) {
  const unpacked = unpack(event);
  if (!unpacked) return;
  if (unpacked.stream) applyStream(ctx, unpacked.stream, unpacked.envelope, event);
  else applyPlain(ctx, unpacked.envelope, event);
}

function finishTrailingText(rows) {
  if (!rows.length) return rows;
  const last = rows[rows.length - 1];
  if ((last.kind === "message" || last.kind === "thinking") && last.status === "running") {
    const copy = rows.slice();
    copy[copy.length - 1] = { ...last, status: null, output: clipOutput(last.output, true) };
    return copy;
  }
  return rows;
}

export function reduceLiveLogEvent(rows, event) {
  const source = Array.isArray(rows) ? rows : [];
  const ctx = { rows: source.slice(), changed: false };
  try { apply(ctx, event); }
  catch { return source; }
  return ctx.changed ? ctx.rows : source;
}

export function parseLiveLogEvents(events) {
  if (!Array.isArray(events)) return [];
  let rows = [];
  for (const event of events) rows = reduceLiveLogEvent(rows, event);
  return finishTrailingText(rows);
}

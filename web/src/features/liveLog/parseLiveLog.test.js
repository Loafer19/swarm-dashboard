import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseLiveLogEvents, reduceLiveLogEvent } from "./parseLiveLog.js";

const dir = dirname(fileURLToPath(import.meta.url));
const load = (name) => JSON.parse(readFileSync(join(dir, "fixtures", name), "utf8"));

const KINDS = new Set(["tool", "message", "thinking", "error"]);
const ICONS = new Set(["read", "shell", "search", "edit", "write", "glob", "message", "think", "error", "tool"]);
const STATUSES = new Set(["running", "ok", "error", null]);

function assertRow(row) {
  assert.equal(typeof row.id, "string");
  assert.ok(row.id.length > 0);
  assert.ok(KINDS.has(row.kind));
  assert.ok(ICONS.has(row.icon));
  assert.ok(row.toolName === null || typeof row.toolName === "string");
  assert.equal(typeof row.argsSummary, "string");
  assert.ok(STATUSES.has(row.status));
  assert.ok(row.durationMs === null || (typeof row.durationMs === "number" && row.durationMs >= 0));
  assert.ok(row.timestamp === null || typeof row.timestamp === "string");
  assert.equal(typeof row.output, "string");
  assert.equal(row.output.includes("\"tool_call\""), false);
  assert.equal(row.argsSummary.includes("\"tool_call\""), false);
  assert.equal(row.argsSummary.includes("readToolCall"), false);
  assert.equal(row.argsSummary.includes("shellToolCall"), false);
  assert.equal(row.output.includes("readToolCall"), false);
  assert.equal(row.output.includes("shellToolCall"), false);
}

test("grok tool calls collapse to one row with path, command, and duration", () => {
  const events = load("grok-stream.json");
  const rows = parseLiveLogEvents(events);
  rows.forEach(assertRow);
  assert.deepEqual(rows.map((row) => row.kind), ["thinking", "message", "tool", "tool", "tool", "message"]);
  assert.equal(rows.some((row) => row.output.includes("USER_PROMPT_HIDDEN")), false);
  assert.equal(rows.some((row) => row.output === "I'll open the read route.The route is in read.js."), false);

  const read = rows[2];
  assert.equal(read.id, "call_read_1");
  assert.equal(read.icon, "read");
  assert.equal(read.toolName, "Read");
  assert.equal(read.argsSummary, "web/src/logParse.js:34-48");
  assert.equal(read.status, "ok");
  assert.equal(read.durationMs, 250);
  assert.equal(read.output, "export function mountRead() {");
  assert.equal(read.timestamp, "2023-11-14T22:13:20.000Z");
  assert.equal(read.raw.subtype, "completed");
  assert.equal(read.raw.call_id, "call_read_1");

  const shell = rows[3];
  assert.equal(shell.id, "call_shell_1");
  assert.equal(shell.kind, "tool");
  assert.equal(shell.icon, "shell");
  assert.equal(shell.toolName, "Shell");
  assert.equal(shell.argsSummary, "npm test -- --run live-log");
  assert.equal(shell.status, "error");
  assert.equal(shell.durationMs, 800);
  assert.equal(shell.output, "Error: 1 failed");

  const grep = rows[4];
  assert.equal(grep.icon, "search");
  assert.equal(grep.toolName, "grep");
  assert.equal(grep.argsSummary, "server/routes/read.js");
  assert.equal(grep.status, "ok");
  assert.equal(grep.output, "server/routes/read.js:12");
  assert.equal(grep.argsSummary.includes("mountRead"), false);
  assert.equal(grep.argsSummary.includes("{"), false);
});

test("reduceLiveLogEvent merges started and completed without mutating prior rows", () => {
  const events = load("grok-stream.json");
  const started = events.find((event) => event.call_id === "call_read_1" && event.subtype === "started");
  const completed = events.find((event) => event.call_id === "call_read_1" && event.subtype === "completed");
  const running = reduceLiveLogEvent([], started);
  assert.equal(running.length, 1);
  assert.equal(running[0].status, "running");
  assert.equal(running[0].output, "");
  assert.equal(running[0].durationMs, null);
  const snapshot = JSON.parse(JSON.stringify(running));
  const done = reduceLiveLogEvent(running, completed);
  assert.deepEqual(running, snapshot);
  assert.notEqual(done, running);
  assert.equal(done.length, 1);
  assert.equal(done[0].id, "call_read_1");
  assert.equal(done[0].status, "ok");
  assert.equal(done[0].output, "export function mountRead() {");
});

test("empty STARTED and COMPLETED rows are dropped", () => {
  const rows = parseLiveLogEvents(load("grok-empty.json"));
  assert.deepEqual(rows, []);
});

test("messages, thinking, and errors stay distinct", () => {
  const rows = parseLiveLogEvents(load("grok-message-thinking-error.json"));
  rows.forEach(assertRow);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].kind, "thinking");
  assert.equal(rows[0].icon, "think");
  assert.equal(rows[0].toolName, null);
  assert.equal(rows[0].status, null);
  assert.equal(rows[0].output, "Look at the route.");
  assert.equal(rows[1].kind, "message");
  assert.equal(rows[1].icon, "message");
  assert.equal(rows[1].id, "msg_1");
  assert.equal(rows[1].output, "The logs route is already there.");
  assert.equal(rows[1].status, null);
  assert.equal(rows[2].kind, "error");
  assert.equal(rows[2].icon, "error");
  assert.equal(rows[2].status, "error");
  assert.equal(rows[2].output, "provider timed out");
});

test("shell alias and function tools keep file bodies out of the summary", () => {
  const alias = parseLiveLogEvents(load("grok-shell-alias.json"));
  assert.equal(alias.length, 1);
  assert.equal(alias[0].icon, "shell");
  assert.equal(alias[0].toolName, "Shell");
  assert.equal(alias[0].argsSummary, "pwd");
  assert.equal(alias[0].status, "ok");
  assert.equal(alias[0].output, "/repo");
  assert.equal(alias[0].durationMs, 100);

  const tools = parseLiveLogEvents(load("grok-function-tools.json"));
  assert.equal(tools.length, 2);
  assert.equal(tools[0].icon, "edit");
  assert.equal(tools[0].toolName, "StrReplace");
  assert.equal(tools[0].argsSummary, "server/routes/read.js");
  assert.equal(tools[0].output, "updated");
  assert.equal(tools[1].icon, "write");
  assert.equal(tools[1].toolName, "Write");
  assert.equal(tools[1].argsSummary, "web/src/features/liveLog/parseLiveLog.js");
  assert.equal(tools[1].output, "wrote 1 file");
  const visible = JSON.stringify(tools.map((row) => ({ ...row, raw: undefined })));
  assert.equal(visible.includes("SECRET_OLD"), false);
  assert.equal(visible.includes("SECRET_NEW"), false);
  assert.equal(visible.includes("export const nope"), false);
});

test("grok streaming-json tool updates collapse and thoughts join", () => {
  const rows = parseLiveLogEvents(load("grok-acp-stream.json"));
  rows.forEach(assertRow);
  assert.deepEqual(rows.map((row) => row.kind), ["thinking", "tool", "message"]);
  assert.equal(rows[0].output, "Check routes.");
  assert.equal(rows[1].id, "call_acp_1");
  assert.equal(rows[1].icon, "read");
  assert.equal(rows[1].toolName, "Read");
  assert.equal(rows[1].argsSummary, "server/routes/read.js:12-16");
  assert.equal(rows[1].status, "ok");
  assert.equal(rows[1].output, "export function mountRead");
  assert.equal(rows[2].output, "Found the mount.");
  assert.equal(rows[2].status, null);
});

test("claude tool_use and tool_result are one row", () => {
  const rows = parseLiveLogEvents(load("claude-stream.json"));
  rows.forEach(assertRow);
  assert.deepEqual(rows.map((row) => [row.kind, row.icon, row.status]), [
    ["thinking", "think", null],
    ["message", "message", null],
    ["tool", "read", "ok"],
    ["tool", "shell", "error"],
    ["tool", "search", "ok"],
    ["error", "error", "error"],
  ]);
  assert.equal(rows[1].id, "msg_open");
  assert.equal(rows[1].output, "Opening the route.");
  assert.equal(rows[0].output, "Need the handler.");
  assert.equal(rows[2].id, "toolu_read");
  assert.equal(rows[2].toolName, "Read");
  assert.equal(rows[2].argsSummary, "server/routes/read.js:12-16");
  assert.equal(rows[2].output, "export function mountRead(app) {");
  assert.equal(rows[3].id, "toolu_bash");
  assert.equal(rows[3].toolName, "Bash");
  assert.equal(rows[3].argsSummary, "node --check server/routes/read.js");
  assert.equal(rows[3].output, "SyntaxError: unexpected token");
  assert.equal(rows[4].id, "srv_1");
  assert.equal(rows[4].toolName, "web_search");
  assert.equal(rows[4].argsSummary, "");
  assert.equal(rows[4].output, "Read route");
  assert.equal(rows[5].output, "SyntaxError: unexpected token");
});

test("codex command_execution merges and separates thinking, message, and error", () => {
  const rows = parseLiveLogEvents(load("codex-stream.json"));
  rows.forEach(assertRow);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].kind, "thinking");
  assert.equal(rows[0].id, "item_r");
  assert.equal(rows[0].output, "Check the route.");
  assert.equal(rows[0].status, null);
  assert.equal(rows[1].kind, "tool");
  assert.equal(rows[1].id, "item_c");
  assert.equal(rows[1].icon, "shell");
  assert.equal(rows[1].toolName, "Shell");
  assert.equal(rows[1].argsSummary, "sed -n 12,16p server/routes/read.js");
  assert.equal(rows[1].status, "ok");
  assert.equal(rows[1].output, "export function mountRead");
  assert.equal(rows[2].kind, "message");
  assert.equal(rows[2].id, "item_m");
  assert.equal(rows[2].output, "The route mounts read handlers.");
  assert.equal(rows[3].kind, "error");
  assert.equal(rows[3].status, "error");
  assert.equal(rows[3].output, "stream closed");
});

test("legacy codex exec events merge a command and skip a repeated final message", () => {
  const rows = parseLiveLogEvents(load("codex-legacy.json"));
  assert.deepEqual(rows.map((row) => row.kind), ["thinking", "tool", "message"]);
  assert.equal(rows[1].id, "call_legacy");
  assert.equal(rows[1].argsSummary, "npm test -- --run live-log");
  assert.equal(rows[1].status, "ok");
  assert.equal(rows[1].output, "pass");
  assert.equal(rows[2].output, "Tests passed.");
});

test("server log envelopes use payload once and keep plain stderr", () => {
  const rows = parseLiveLogEvents(load("server-log-envelope.json"));
  rows.forEach(assertRow);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].id, "call_env");
  assert.equal(rows[0].kind, "tool");
  assert.equal(rows[0].icon, "read");
  assert.equal(rows[0].argsSummary, "web/src/logParse.js:34-48");
  assert.equal(rows[0].status, "ok");
  assert.equal(rows[0].durationMs, 500);
  assert.equal(rows[0].output, "function classify(obj) {");
  assert.equal(rows[0].timestamp, "2026-04-01T12:00:00.000Z");
  assert.equal(rows[1].kind, "error");
  assert.equal(rows[1].output, "disk full");
  assert.equal(rows[2].kind, "message");
  assert.equal(rows[2].output, "Waiting for the model");
  assert.equal(rows[3].kind, "message");
  assert.equal(rows[3].id, "msg_env");
  assert.equal(rows[3].output, "The logs route is already there.");
});

test("dashboard tool payloads collapse to one shell row", () => {
  const rows = parseLiveLogEvents(load("dashboard-tool.json"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "run_demo:bash:1");
  assert.equal(rows[0].kind, "tool");
  assert.equal(rows[0].icon, "shell");
  assert.equal(rows[0].argsSummary, "npm test -- --run live-log");
  assert.equal(rows[0].status, "error");
  assert.equal(rows[0].output, "exit 1");
  assert.equal(rows[0].durationMs, 1250);
});

test("parallel tool calls stay on their own ids", () => {
  const rows = parseLiveLogEvents([
    { type: "tool_call", subtype: "started", call_id: "a", tool_call: { readToolCall: { args: { path: "a.js" } } }, timestamp_ms: 1 },
    { type: "tool_call", subtype: "started", call_id: "b", tool_call: { shellToolCall: { args: { command: "pwd" } } }, timestamp_ms: 2 },
    { type: "tool_call", subtype: "completed", call_id: "b", tool_call: { shellToolCall: { args: { command: "pwd" }, result: { success: { stdout: "/repo\n", exitCode: 0 } } } }, timestamp_ms: 50 },
    { type: "tool_call", subtype: "completed", call_id: "a", tool_call: { readToolCall: { args: { path: "a.js" }, result: { success: { content: "alpha" } } } }, timestamp_ms: 80 },
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, "a");
  assert.equal(rows[0].status, "ok");
  assert.equal(rows[0].output, "alpha");
  assert.equal(rows[0].argsSummary, "a.js");
  assert.equal(rows[1].id, "b");
  assert.equal(rows[1].status, "ok");
  assert.equal(rows[1].argsSummary, "pwd");
  assert.equal(rows[1].output, "/repo");
});

test("corrupt or missing input does not throw", () => {
  assert.deepEqual(parseLiveLogEvents(null), []);
  assert.deepEqual(parseLiveLogEvents(undefined), []);
  assert.deepEqual(parseLiveLogEvents("nope"), []);
  assert.deepEqual(parseLiveLogEvents([null, 1, { type: "nope" }, "{not json", "STARTED"]), []);
  const rows = parseLiveLogEvents(load("grok-message-thinking-error.json"));
  assert.equal(reduceLiveLogEvent(rows, null), rows);
  assert.equal(reduceLiveLogEvent(rows, { type: "tool_call", subtype: "completed" }), rows);
});

test("truncated large tool completions finish the started row and decode byte output", () => {
  const start = { type: "tool_call", subtype: "started", call_id: "large", tool_call: { function: { name: "grep", arguments: JSON.stringify({ pattern: "needle", path: "web/src" }) } } };
  const output = "needle ".repeat(2000);
  const done = { type: "tool_call", subtype: "completed", call_id: "large", tool_call: { function: { name: "grep", arguments: JSON.stringify({ pattern: "needle", path: "web/src" }), result: { success: { stdout: [...Buffer.from(output)] } } } } };
  const envelope = { runId: "r", seq: 2, stream: "stdout", message: JSON.stringify(done).slice(0, 8000) };
  const rows = parseLiveLogEvents([start, envelope]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "ok");
  assert.ok(rows[0].output.startsWith("needle needle"));
  assert.ok(rows[0].argsSummary.includes("web/src"));
  assertRow(rows[0]);

  const read = { type: "tool_call", subtype: "completed", call_id: "read-large", tool_call: { readToolCall: { args: { path: "big.txt" }, result: { success: { content: 'line with "quotes"' + String.fromCharCode(10) + "x".repeat(9000) } } } } };
  const recovered = parseLiveLogEvents([JSON.stringify(read).slice(0, 8000)]);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].argsSummary, "big.txt");
  assert.ok(recovered[0].output.startsWith('line with "quotes"'));
  assertRow(recovered[0]);
});

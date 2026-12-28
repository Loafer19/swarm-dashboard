// Turn a raw CLI event stream (one JSON object per line) into readable
// messages, thoughts and tool calls. Plain text lines pass through unchanged.

function textOf(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join("\n");
  if (typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (value.content != null) return textOf(value.content);
    if (typeof value.message === "string") return value.message;
  }
  return "";
}

function shortJson(value, max = 220) {
  if (value == null) return "";
  let s = typeof value === "string" ? value : "";
  if (!s) { try { s = JSON.stringify(value); } catch { s = String(value); } }
  s = s.replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max) + "…" : s;
}

function toolDetail(input) {
  if (input == null) return "";
  if (typeof input === "string") return shortJson(input);
  if (typeof input === "object") {
    const key = ["command", "cmd", "file_path", "path", "pattern", "query", "url", "description"].find((k) => input[k] != null);
    if (key) return shortJson(input[key]);
  }
  return shortJson(input);
}

function classify(obj) {
  const type = String(obj.type || obj.event || "").toLowerCase();
  const sub = String(obj.subtype || "").toLowerCase();
  if (type === "thinking" || type === "reasoning" || sub.includes("thinking")) {
    return { kind: "thinking", text: textOf(obj.text ?? obj.delta ?? obj.data ?? obj.content ?? obj.message) };
  }
  if (type.includes("tool_result") || type === "tool_output" || (type === "user" && Array.isArray(obj.message?.content) && obj.message.content.some((c) => c?.type === "tool_result"))) {
    const content = obj.message?.content ?? obj.content ?? obj.output ?? obj.result;
    const isErr = Boolean(obj.is_error || obj.error);
    return { kind: isErr ? "error" : "result", text: textOf(content) || shortJson(content, 400) };
  }
  if (type.includes("tool") || obj.tool_name || obj.toolName || obj.tool) {
    const name = obj.tool_name || obj.toolName || obj.name || obj.tool || obj.subtype || "tool";
    const input = obj.input ?? obj.arguments ?? obj.params ?? obj.rawInput ?? obj.tool_input;
    return { kind: "tool", name: String(name), text: toolDetail(input) };
  }
  if (type === "assistant" || type === "message" || type === "text" || type === "agent_message") {
    const content = obj.message?.content ?? obj.content ?? obj.text ?? obj.delta;
    if (Array.isArray(content)) {
      const out = [];
      for (const c of content) {
        if (!c || typeof c !== "object") { if (typeof c === "string") out.push({ kind: "message", text: c }); continue; }
        if (c.type === "tool_use") out.push({ kind: "tool", name: String(c.name || "tool"), text: toolDetail(c.input) });
        else if (c.type === "thinking") out.push({ kind: "thinking", text: textOf(c.thinking ?? c.text) });
        else out.push({ kind: "message", text: textOf(c) });
      }
      return out;
    }
    return { kind: "message", text: textOf(content) };
  }
  if (type === "result" || type === "done" || type === "session_summary") {
    return { kind: obj.is_error || sub.includes("error") ? "error" : "done", text: textOf(obj.result ?? obj.text ?? obj.message) || (sub ? "Result: " + sub : "Finished") };
  }
  if (type === "error" || obj.error) {
    return { kind: "error", text: textOf(obj.error ?? obj.message) || shortJson(obj) };
  }
  if (type === "system" || type === "init" || type === "session" || type === "status") {
    const bits = [type + (sub ? "/" + sub : ""), obj.model, obj.session_id ? "session " + String(obj.session_id).slice(0, 8) : ""].filter(Boolean);
    return { kind: "system", text: bits.join(" · ") };
  }
  if (type === "user") return { kind: "prompt", text: textOf(obj.message?.content ?? obj.content ?? obj.text) };
  const t = textOf(obj.text ?? obj.message ?? obj.content);
  return { kind: "system", text: t || shortJson(obj) };
}

export function parseLogStream(text) {
  const lines = String(text || "").split("\n");
  const items = [];
  let jsonLines = 0;
  const push = (item) => {
    if (!item) return;
    const last = items[items.length - 1];
    // Streaming deltas of the same kind are joined into one block.
    if (last && (item.kind === "thinking" || item.kind === "message") && last.kind === item.kind && item.delta) {
      last.text += item.text || "";
      return;
    }
    if (item.kind !== "tool" && !String(item.text || "").trim()) return;
    items.push({ ...item, text: String(item.text || "") });
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("{") && line.endsWith("}")) {
      let obj = null;
      try { obj = JSON.parse(line); } catch { obj = null; }
      if (obj && typeof obj === "object") {
        jsonLines++;
        const delta = String(obj.subtype || "").toLowerCase() === "delta";
        const res = classify(obj);
        for (const r of Array.isArray(res) ? res : [res]) push({ ...r, delta });
        continue;
      }
    }
    push({ kind: "text", text: raw });
  }
  return { items, jsonLines };
}

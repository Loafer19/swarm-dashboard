// Turn heartbeat run events into structured activity cards.
// Reads, in order: event.payload (Paperclip heartbeat_run_events.payload, slimmed
// by the server), a JSON object stored in event.message (adapter stdout), then
// the plain message text. Unknown shapes are skipped. Nothing here renders HTML.

const ACTIVE = new Set(["running", "queued", "starting"]);
const PATH_RE = /(?:^|[\s`'"(])((?:[\w.@~-]+\/)+[\w.@~-]+(?:\.[\w.+-]+)?|[\w.@~-]+\.(?:md|markdown|ts|tsx|js|jsx|mjs|cjs|json|py|go|rs|css|yml|yaml|toml|html|txt))(?=$|[\s`'")\],:;])/g;
const TOOL_RE = /(?:^|\n)\s*(?:warn\s*·\s*)?(read_file|write_file|edit|bash|grep|search|git|gh|apply_patch|Read|Write|Edit)\s+([^\n]+)/;
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/gi;

function emptyCard() {
  return {
    tool: "",
    text: "",
    command: "",
    status: "ok",
    callId: "",
    files: [],
    commits: [],
    prs: [],
    urls: [],
    usage: null,
  };
}

function clip(value, max = 400) {
  const s = typeof value === "string" ? value : "";
  const t = s.replace(/\s+$/g, "");
  return t.length > max ? t.slice(0, max) + "…" : t;
}

function pickNum(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    if (obj[key] == null || obj[key] === "") continue;
    const n = typeof obj[key] === "number" ? obj[key] : Number(obj[key]);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function safeHref(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s || /[\s<>"']/.test(s)) return null;
  s = s.replace(/[),.;!?]+$/g, "");
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const url = new URL(s);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function fmtStepCost(cents) {
  const n = Number(cents);
  if (!Number.isFinite(n)) return "—";
  const usd = n / 100;
  const abs = Math.abs(usd);
  const sign = usd < 0 ? "-$" : "$";
  if (abs !== 0 && abs < 0.01) return sign + abs.toFixed(4);
  return sign + abs.toFixed(2);
}

function asRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value;
}

function coerceObject(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try { return JSON.parse(trimmed); } catch { return null; }
  }
  if (Array.isArray(value) || asRecord(value)) return value;
  return null;
}

function normalizeStatus(value) {
  const s = String(value || "").toLowerCase();
  if (!s) return null;
  if (/\b(fail|failed|error|cancelled|canceled|timed_out|timeout|aborted)\b/.test(s)) return "failed";
  if (/\b(start|started|running|progress|progressed|pending|in_progress|working)\b/.test(s)) return "running";
  if (/\b(ok|success|succeeded|done|complete|completed|pass|passed|finished)\b/.test(s)) return "ok";
  return null;
}

function envelopeStatus(raw) {
  const level = String(raw?.level || "").toLowerCase();
  const type = String(raw?.type || "");
  if (level === "error" || /\.(failed|error)$/.test(type)) return "failed";
  if (/\.(started|progressed)$/.test(type)) return "running";
  if (/\.(completed|succeeded)$/.test(type)) return "ok";
  return null;
}

function actionFromName(name) {
  const n = String(name || "").toLowerCase().replace(/[\s-]+/g, "_");
  if (!n) return null;
  if (/write_file|^write$|create|new_file/.test(n)) return "created";
  if (/edit|patch|str_replace|modify|update/.test(n)) return "edited";
  if (/^read|read_file|view|open|cat|get_file/.test(n)) return "read";
  return null;
}

function normalizeAction(value, tool) {
  const fromValue = actionFromName(value);
  if (fromValue) return fromValue;
  const s = String(value || "").toLowerCase();
  if (/^read$|viewed|opened/.test(s)) return "read";
  if (/^edit|modif|patch|updat/.test(s)) return "edited";
  if (/^creat|^add|new/.test(s)) return "created";
  return actionFromName(tool);
}

function addFile(card, path, action) {
  if (typeof path !== "string") return;
  const cleaned = path.trim().replace(/^[`'"\s]+|[`'",\s]+$/g, "");
  if (!cleaned || cleaned.length > 240 || /:\/\//.test(cleaned) || /\s/.test(cleaned)) return;
  if (!/[/.]/.test(cleaned) || !/[a-z]/i.test(cleaned)) return;
  const rank = { read: 1, edited: 2, created: 3 };
  const next = rank[action] ? action : "read";
  const prev = card.files.find((f) => f.path === cleaned);
  if (!prev) card.files.push({ path: cleaned, action: next });
  else if (rank[next] > rank[prev.action]) prev.action = next;
}

function addCommit(card, commit) {
  if (!commit) return;
  const sha = typeof commit.sha === "string" ? commit.sha.trim() : "";
  const url = safeHref(commit.url || "");
  if (!sha && !url) return;
  const subject = typeof commit.subject === "string" ? commit.subject.slice(0, 160) : "";
  const prev = card.commits.find((c) => (sha && c.sha && c.sha.toLowerCase() === sha.toLowerCase()) || (url && c.url === url));
  if (prev) {
    if (!prev.sha && sha) prev.sha = sha.slice(0, 40);
    if (!prev.url && url) prev.url = url;
    if (!prev.subject && subject) prev.subject = subject;
    return;
  }
  card.commits.push({ sha: sha.slice(0, 40), url: url || "", subject });
}

function addPr(card, pr) {
  if (!pr) return;
  const url = safeHref(pr.url || "");
  const number = Number.isFinite(Number(pr.number)) ? Number(pr.number) : null;
  if (!url && number == null) return;
  const key = url || "#" + number;
  if (card.prs.some((p) => (p.url || "#" + p.number) === key)) return;
  card.prs.push({
    number,
    url: url || "",
    title: typeof pr.title === "string" ? pr.title.slice(0, 160) : "",
  });
}

function addUrl(card, raw) {
  const href = safeHref(raw);
  if (!href) return;
  const commit = href.match(/\/commit\/([0-9a-f]{7,40})(?:$|[/?#])/i);
  if (commit) {
    addCommit(card, { sha: commit[1], url: href });
    return;
  }
  const pr = href.match(/\/pull\/(\d+)(?:$|[/?#])/);
  if (pr) {
    addPr(card, { number: Number(pr[1]), url: href });
    return;
  }
  if (!card.urls.includes(href)) card.urls.push(href);
}

function commandText(value) {
  if (typeof value === "string") return value.trim().slice(0, 240);
  if (Array.isArray(value)) return value.filter((part) => typeof part === "string").join(" ").trim().slice(0, 240);
  return "";
}

function readUsage(obj) {
  const root = asRecord(obj);
  if (!root) return null;
  const bags = [];
  const pushBag = (value) => {
    const rec = asRecord(value);
    if (rec) bags.push(rec);
  };
  pushBag(root.usage);
  pushBag(root.usageMetadata);
  pushBag(root.stats);
  pushBag(root.tokens);
  const prp = asRecord(root.prpEvent);
  const inner = prp ? asRecord(prp.payload) : null;
  if (inner) {
    pushBag(inner);
    pushBag(inner.usage);
  }
  pushBag(asRecord(root.payload));
  if (root.inputTokens != null || root.outputTokens != null || root.input_tokens != null || root.costCents != null || root.costUsd != null || root.total_cost_usd != null) {
    bags.push(root);
  }
  let input = null;
  let output = null;
  let cost = null;
  let seen = false;
  for (const bag of bags) {
    const i = pickNum(bag, ["inputTokens", "input_tokens", "promptTokenCount"]);
    const o = pickNum(bag, ["outputTokens", "output_tokens", "candidatesTokenCount"]);
    const cents = pickNum(bag, ["costCents", "cost_cents"]);
    const usd = pickNum(bag, ["costUsd", "cost_usd", "total_cost_usd", "totalCostUsd", "cost"]);
    if (i == null && o == null && cents == null && usd == null) continue;
    seen = true;
    if (input == null && i != null) input = i;
    if (output == null && o != null) output = o;
    if (cost == null && cents != null) cost = cents;
    else if (cost == null && usd != null) cost = Math.round(usd * 10000) / 100;
  }
  if (!seen) return null;
  return { input, output, costCents: cost };
}

function pathFromInput(input, tool) {
  const rec = asRecord(input);
  if (!rec) {
    if (typeof input === "string" && actionFromName(tool)) return input;
    return "";
  }
  const direct = rec.file_path || rec.filePath || rec.path || rec.file || rec.target_file || rec.targetFile || rec.target;
  return typeof direct === "string" ? direct : "";
}

function absorbFiles(card, obj, tool) {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 16)) {
      if (typeof item === "string") addFile(card, item, normalizeAction("", tool) || "read");
      else absorbFiles(card, item, tool);
    }
    return;
  }
  const path = pathFromInput(obj, tool);
  if (path) addFile(card, path, normalizeAction(obj.action || obj.op || obj.kind, tool) || "read");
  if (Array.isArray(obj.files)) absorbFiles(card, obj.files, tool);
  if (Array.isArray(obj.paths)) absorbFiles(card, obj.paths, tool);
}

function readCommit(obj) {
  const rec = asRecord(obj);
  if (!rec) return null;
  if (typeof rec.commit === "string") return { sha: rec.commit, url: "", subject: "" };
  if (asRecord(rec.commit)) {
    const c = rec.commit;
    return { sha: c.sha || c.id || "", url: c.url || c.html_url || c.htmlUrl || "", subject: c.subject || c.title || c.message || "" };
  }
  if (typeof rec.sha === "string" && rec.sha.length >= 7) return { sha: rec.sha, url: rec.url || "", subject: rec.subject || "" };
  return null;
}

function readPr(obj) {
  const rec = asRecord(obj);
  if (!rec) return null;
  const pr = asRecord(rec.pr) || asRecord(rec.pullRequest) || asRecord(rec.pull_request);
  if (!pr && rec.number == null) return null;
  const src = pr || rec;
  return { number: src.number, url: src.url || src.html_url || src.htmlUrl || "", title: src.title || src.subject || "" };
}

function readToolName(obj) {
  const rec = asRecord(obj);
  if (!rec) return "";
  const name = rec.tool || rec.toolName || rec.tool_name || rec.name;
  return typeof name === "string" ? name.trim().slice(0, 80) : "";
}

function readCallId(obj) {
  const rec = asRecord(obj);
  if (!rec) return "";
  const id = rec.toolCallId || rec.tool_call_id || rec.toolUseId || rec.tool_use_id || rec.tool_id || rec.callId || rec.call_id || rec.id;
  return typeof id === "string" || typeof id === "number" ? String(id).slice(0, 80) : "";
}

function toolBlocks(obj) {
  const rec = asRecord(obj);
  if (!rec) return [];
  const blocks = [];
  const content = Array.isArray(rec.content) ? rec.content : (asRecord(rec.message) && Array.isArray(rec.message.content) ? rec.message.content : null);
  if (content) {
    for (const block of content) {
      if (asRecord(block) && (block.type === "tool_use" || block.type === "tool_call" || block.type === "tool_result")) blocks.push(block);
    }
  }
  if (rec.type === "tool_use" || rec.type === "tool_call" || rec.type === "tool_result") blocks.push(rec);
  const call = asRecord(rec.tool_call) || asRecord(rec.toolCall);
  if (call) {
    for (const [name, body] of Object.entries(call)) {
      if (asRecord(body)) blocks.push({ type: "tool_use", name, input: body.args || body.input || body.arguments || body, id: body.id });
    }
  }
  return blocks.slice(0, 8);
}

function cardFromBlock(block, raw) {
  const card = emptyCard();
  const type = String(block.type || "");
  if (type === "tool_result") {
    card.callId = readCallId(block) || (typeof block.tool_use_id === "string" ? block.tool_use_id : "");
    card.status = block.is_error === true || block.isError === true || block.status === "error" ? "failed" : "ok";
    const output = block.output ?? block.content ?? block.result;
    card.text = clip(typeof output === "string" ? output : "");
    card.usage = readUsage(block);
    return card;
  }
  const tool = (typeof block.name === "string" && block.name) || (typeof block.tool_name === "string" && block.tool_name) || readToolName(block);
  const input = block.input || block.parameters || block.args || block.arguments || block;
  card.tool = String(tool || "tool").slice(0, 80);
  card.callId = readCallId(block);
  card.command = commandText(asRecord(input)?.command || asRecord(input)?.cmd);
  absorbFiles(card, input, card.tool);
  const path = pathFromInput(input, card.tool);
  if (path) addFile(card, path, actionFromName(card.tool) || "read");
  card.usage = readUsage(block) || readUsage(input);
  card.status = normalizeStatus(block.status) || envelopeStatus(raw) || (type === "tool_use" || type === "tool_call" ? "running" : "ok");
  card.text = clip(typeof raw.message === "string" ? raw.message : "");
  return card;
}

function cardFromObject(obj, raw) {
  const cards = [];
  const blocks = toolBlocks(obj);
  for (const block of blocks) cards.push(cardFromBlock(block, raw));
  if (cards.length) {
    const usage = readUsage(obj);
    if (usage && !cards[cards.length - 1].usage) cards[cards.length - 1].usage = usage;
    return cards;
  }
  const card = emptyCard();
  card.tool = readToolName(obj);
  card.callId = readCallId(obj);
  card.command = commandText(obj.command || obj.cmd || obj.argv);
  absorbFiles(card, obj, card.tool);
  const input = asRecord(obj.input) || asRecord(obj.parameters) || asRecord(obj.args) || asRecord(obj.arguments) || asRecord(obj.toolInput) || asRecord(obj.tool_input);
  if (input) {
    if (!card.command) card.command = commandText(input.command || input.cmd);
    absorbFiles(card, input, card.tool);
  }
  addCommit(card, readCommit(obj));
  addPr(card, readPr(obj));
  for (const key of ["url", "href", "html_url", "htmlUrl", "link"]) addUrl(card, obj[key]);
  for (const key of ["urls", "links"]) {
    const list = obj[key];
    if (Array.isArray(list)) for (const item of list.slice(0, 8)) addUrl(card, typeof item === "string" ? item : item?.url || item?.href);
  }
  card.usage = readUsage(obj);
  const status = normalizeStatus(obj.status || obj.outcome || obj.state) || envelopeStatus(raw);
  card.status = status || (card.tool || card.command ? "ok" : "ok");
  if (obj.exitCode != null && Number(obj.exitCode) !== 0) card.status = "failed";
  if (obj.exit_code != null && Number(obj.exit_code) !== 0) card.status = "failed";
  card.text = clip(typeof raw.message === "string" ? raw.message : (typeof obj.summary === "string" ? obj.summary : ""));
  const kind = asRecord(obj.prpEvent)?.payload?.kind || asRecord(obj.payload)?.kind || obj.kind;
  if (!card.tool && kind === "usage") card.tool = "usage";
  if (!card.tool && (obj.span === "tool.execute" || String(raw.type || "") === "step")) card.tool = obj.span ? "tool" : "plan";
  return [card];
}

function absorbText(card, message) {
  if (!message) return;
  const toolLine = message.match(TOOL_RE);
  if (toolLine) {
    const name = toolLine[1];
    const rest = toolLine[2].trim();
    if (!card.tool) card.tool = name;
    const action = actionFromName(name);
    if (action) addFile(card, rest.split(/\s+/)[0], action);
    else if (!card.command) card.command = rest.slice(0, 240);
    if (name.toLowerCase() === "bash" || name.toLowerCase() === "git" || name.toLowerCase() === "gh") {
      if (!card.command) card.command = rest.slice(0, 240);
    }
  }
  const commitLine = message.match(/^\s*\[[\w./-]+\s+([0-9a-f]{7,40})\]\s*(.*)$/m);
  if (commitLine) addCommit(card, { sha: commitLine[1], subject: commitLine[2].trim(), url: "" });
  const commitWord = message.match(/\bcommit\s+([0-9a-f]{7,40})\b/i);
  if (commitWord) addCommit(card, { sha: commitWord[1], subject: "", url: "" });
  const prWord = message.match(/\b(?:PR|pull request)\s*#(\d+)\b/i);
  if (prWord) addPr(card, { number: Number(prWord[1]), url: "", title: "" });
  PATH_RE.lastIndex = 0;
  let match;
  const toolAction = actionFromName(card.tool);
  while ((match = PATH_RE.exec(message))) {
    if (card.files.length >= 8) break;
    addFile(card, match[1], toolAction || "read");
  }
  URL_RE.lastIndex = 0;
  let url;
  while ((url = URL_RE.exec(message))) addUrl(card, url[0]);
}

function cardFromText(message, raw) {
  const card = emptyCard();
  card.text = clip(message);
  card.status = envelopeStatus(raw) || "ok";
  absorbText(card, message);
  if (/^\s*step\b/i.test(message) || raw.type === "step") {
    if (!card.tool) card.tool = "plan";
  }
  if (String(raw.type || "") === "item.completed" && !card.tool && card.usage) card.tool = "usage";
  return card;
}

function meaningful(card) {
  if (!card) return false;
  return Boolean(
    card.tool || card.command || card.files.length || card.commits.length || card.prs.length || card.urls.length || card.usage || card.callId,
  );
}

function stepsFrom(raw) {
  const message = typeof raw.message === "string" ? raw.message : "";
  const payload = coerceObject(raw.payload);
  let cards = [];
  if (payload) {
    const list = Array.isArray(payload) ? payload : [payload];
    for (const item of list.slice(0, 8)) {
      if (item && typeof item === "object") cards.push(...cardFromObject(item, raw));
    }
    cards = cards.filter(meaningful);
  }
  if (!cards.length && message.trim().startsWith("{")) {
    const parsed = coerceObject(message);
    if (parsed && typeof parsed === "object") {
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of list.slice(0, 8)) {
        if (item && typeof item === "object") cards.push(...cardFromObject(item, raw));
      }
      cards = cards.filter(meaningful);
    }
  }
  if (!cards.length) {
    const text = cardFromText(message, raw);
    if (meaningful(text)) cards = [text];
  } else if (message) {
    absorbText(cards[0], message);
  }
  const type = String(raw.type || "");
  for (const card of cards) {
    if (!card.status) card.status = "ok";
    if (!card.tool) {
      if (type === "step") card.tool = "plan";
      else if ((type === "item.completed" || type === "result" || card.usage) && card.usage && !card.files.length && !card.command) card.tool = "usage";
      else if (/^tool/.test(type) || card.command) card.tool = card.command ? "bash" : "tool";
      else if (card.prs.length) card.tool = "gh";
      else if (card.commits.length) card.tool = "git";
      else if (card.urls.length) card.tool = "link";
    }
    if (!card.text) card.text = clip(message);
  }
  return cards.filter(meaningful);
}

function mergeCard(prev, next) {
  if (next.tool && !prev.tool) prev.tool = next.tool;
  if (next.command && !prev.command) prev.command = next.command;
  if (next.text && next.text.length > (prev.text || "").length) prev.text = next.text;
  for (const file of next.files) addFile(prev, file.path, file.action);
  for (const commit of next.commits) addCommit(prev, commit);
  for (const pr of next.prs) addPr(prev, pr);
  for (const url of next.urls) if (!prev.urls.includes(url)) prev.urls.push(url);
  if (next.usage) {
    if (!prev.usage) prev.usage = next.usage;
    else {
      prev.usage = {
        input: prev.usage.input != null ? prev.usage.input : next.usage.input,
        output: prev.usage.output != null ? prev.usage.output : next.usage.output,
        costCents: prev.usage.costCents != null ? prev.usage.costCents : next.usage.costCents,
      };
    }
  }
  if (next.status === "failed" || prev.status === "failed") prev.status = "failed";
  else if (next.status === "ok" || prev.status === "ok") prev.status = "ok";
  else prev.status = next.status || prev.status;
}

function settle(steps, runStatus) {
  const active = ACTIVE.has(String(runStatus || ""));
  if (!steps.length) return;
  if (!active) {
    for (const step of steps) if (step.status === "running") step.status = "ok";
    return;
  }
  for (let i = 0; i < steps.length - 1; i++) {
    if (steps[i].status === "running") steps[i].status = "ok";
  }
  const last = steps[steps.length - 1];
  if (last.status !== "failed") last.status = "running";
}

function summarize(steps) {
  const files = new Map();
  const rank = { read: 1, edited: 2, created: 3 };
  const commits = [];
  const prs = [];
  let tokens = null;
  let costCents = null;
  for (const step of steps) {
    for (const file of step.files) {
      const prev = files.get(file.path);
      if (!prev || rank[file.action] > rank[prev]) files.set(file.path, file.action);
    }
    for (const commit of step.commits) {
      const key = (commit.sha || commit.url).toLowerCase();
      if (!commits.some((c) => (c.sha || c.url).toLowerCase() === key)) commits.push(commit);
    }
    for (const pr of step.prs) {
      const key = pr.url || "#" + pr.number;
      if (!prs.some((p) => (p.url || "#" + p.number) === key)) prs.push(pr);
    }
    if (step.usage) {
      const inp = step.usage.input;
      const out = step.usage.output;
      if (inp != null || out != null) tokens = (tokens || 0) + (inp || 0) + (out || 0);
      if (step.usage.costCents != null) costCents = (costCents || 0) + step.usage.costCents;
    }
  }
  const groups = { read: [], edited: [], created: [] };
  for (const [path, action] of files) groups[action].push(path);
  return {
    steps: steps.length,
    files: files.size,
    commits: commits.length,
    prs: prs.length,
    tokens,
    costCents,
    fileGroups: groups,
    commitLinks: commits,
    prLinks: prs,
  };
}

export function extractActivity(logs, opts = {}) {
  const empty = {
    steps: [],
    summary: { steps: 0, files: 0, commits: 0, prs: 0, tokens: null, costCents: null, fileGroups: { read: [], edited: [], created: [] }, commitLinks: [], prLinks: [] },
  };
  try {
    const list = Array.isArray(logs) ? logs : [];
    const ordered = list.filter((row) => row && typeof row === "object").slice().sort((a, b) => {
      const ta = new Date(a.at || 0).getTime();
      const tb = new Date(b.at || 0).getTime();
      const da = Number.isFinite(ta) ? ta : 0;
      const db = Number.isFinite(tb) ? tb : 0;
      if (da !== db) return da - db;
      return (Number(a.seq) || 0) - (Number(b.seq) || 0);
    });
    const steps = [];
    const byCall = new Map();
    for (const raw of ordered) {
      let parts = [];
      try { parts = stepsFrom(raw); } catch { parts = []; }
      for (const part of parts) {
        const step = {
          ...part,
          key: String(raw.runId || "") + ":" + String(raw.seq ?? "") + ":" + steps.length,
          at: raw.at || null,
          runId: raw.runId || "",
          seq: Number(raw.seq) || 0,
        };
        const callKey = step.callId ? String(step.runId) + ":" + step.callId : "";
        if (callKey && byCall.has(callKey)) mergeCard(byCall.get(callKey), step);
        else {
          if (callKey) byCall.set(callKey, step);
          steps.push(step);
        }
      }
    }
    settle(steps, opts.runStatus);
    return { steps, summary: summarize(steps) };
  } catch {
    return empty;
  }
}

function linkList(step) {
  const links = [];
  for (const commit of step.commits) {
    const label = commit.sha ? commit.sha.slice(0, 7) : "commit";
    links.push((commit.subject ? commit.subject + " " : "") + (commit.url || label));
  }
  for (const pr of step.prs) links.push((pr.title || "PR") + (pr.number != null ? " #" + pr.number : "") + (pr.url ? " " + pr.url : ""));
  links.push(...step.urls);
  return links;
}

export function formatActivity(data) {
  const steps = data?.steps || [];
  if (!steps.length) return "";
  return steps.map((step) => {
    const bits = [step.tool || "step", step.status || ""];
    if (step.command) bits.push(step.command);
    const files = step.files.map((f) => f.action + " " + f.path).join(", ");
    if (files) bits.push(files);
    const links = linkList(step);
    if (links.length) bits.push(links.join(" "));
    if (step.usage) {
      const inp = step.usage.input != null ? step.usage.input : "—";
      const out = step.usage.output != null ? step.usage.output : "—";
      const cost = step.usage.costCents != null ? fmtStepCost(step.usage.costCents) : "—";
      bits.push(inp + " in / " + out + " out / " + cost);
    }
    if (step.text) bits.push(step.text.replace(/\s+/g, " ").trim());
    return bits.filter(Boolean).join(" · ");
  }).join("\n");
}

export function displayText(step) {
  let text = typeof step?.text === "string" ? step.text : "";
  const hide = [];
  for (const commit of step?.commits || []) if (commit.url) hide.push(commit.url);
  for (const pr of step?.prs || []) if (pr.url) hide.push(pr.url);
  for (const url of step?.urls || []) hide.push(url);
  for (const url of hide) text = text.split(url).join(" ");
  text = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return "";
  const path = step.files?.[0]?.path;
  if (step.tool && path && text === step.tool + " " + path) return "";
  if (step.command && (text === step.command || text === "bash " + step.command || text === "warn · bash " + step.command)) return "";
  return text;
}

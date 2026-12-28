// In-memory Paperclip stand-in. Fictional names only. Mutated by control actions and by tickDemo().
import { buildAnalytics, buildAttention } from "../store/analytics.js";
import { annotateStuck } from "../store/stuck.js";
import { attachBudgets } from "../store/budgets.js";
import { deriveHandoffs, mergeHandoffs } from "../store/handoffs.js";

const ACTIVE = new Set(["running", "queued", "starting"]);
const PRIOS = ["low", "medium", "high", "critical", "urgent"];
const STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  throw e;
}

function must(list, id, label) {
  const row = list.find((x) => x.id === id);
  if (!row) fail(404, label + " not found");
  return row;
}

function iso(ms) { return new Date(ms).toISOString(); }

function slug(run) {
  return String(run.issueIdentifier || run.id || "task").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "task";
}

function shaOf(run, seq) {
  let h = 2166136261;
  const s = String(run.id || "run") + ":" + seq;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  const a = (h >>> 0).toString(16).padStart(8, "0");
  const b = (Math.imul(h ^ (seq + 1), 16777619) >>> 0).toString(16).padStart(8, "0");
  return (a + b).slice(0, 12);
}

function harbor(path) {
  return "https://github.com/fable-swarm/harbor/" + path;
}

// One cycle is a realistic heartbeat: read, edit, create, a command, a commit, a PR, then usage.
// Some steps carry tokens without a USD cost so the console can show a graceful "—".
function makeStep(run, seq) {
  const id = slug(run);
  const kind = seq % 8;
  const base = { level: "info", stream: "stdout" };
  if (kind === 0) {
    const label = (run.issueIdentifier || "task") + (run.issueTitle ? " " + run.issueTitle : "");
    return {
      ...base,
      type: "step",
      message: "step " + ((seq % 8) + 1) + "/8 · " + label,
      payload: { tool: "plan", status: "ok", summary: run.issueTitle || "open the brief" },
    };
  }
  if (kind === 1) {
    const path = "notes/" + id + "-brief.md";
    return {
      ...base,
      type: "tool.execution.completed",
      message: "read_file " + path,
      payload: {
        toolName: "read_file",
        status: "completed",
        files: [{ path, action: "read" }],
        usage: { inputTokens: 820, outputTokens: 120, costCents: 6 },
      },
    };
  }
  if (kind === 2) {
    const path = "src/" + id + "/export.ts";
    return {
      ...base,
      type: "tool",
      message: "edit " + path,
      payload: {
        tool: "edit",
        status: "ok",
        files: [{ path, action: "edited" }],
        usage: { inputTokens: 1400, outputTokens: 360 },
      },
    };
  }
  if (kind === 3) {
    const path = "fixtures/" + id + "-tokens.json";
    return {
      ...base,
      type: "tool",
      message: "write_file " + path,
      payload: {
        tool: "write_file",
        status: "ok",
        files: [{ path, action: "created" }],
        usage: { inputTokens: 300, outputTokens: 90, costCents: 4 },
      },
    };
  }
  if (kind === 4) {
    const command = "npm test -- --run " + id;
    return {
      ...base,
      type: "tool.execution.started",
      message: "bash " + command,
      payload: {
        toolName: "bash",
        toolCallId: String(run.id || "run") + ":bash:" + seq,
        status: "started",
        command,
        usage: { inputTokens: 90, outputTokens: 40, costCents: 2 },
      },
    };
  }
  if (kind === 5) {
    const sha = shaOf(run, seq);
    const url = harbor("commit/" + sha);
    const subject = "export " + (run.issueIdentifier || "tokens");
    return {
      ...base,
      type: "tool",
      message: "[main " + sha + "] " + subject + "\n" + url,
      payload: {
        tool: "git",
        status: "ok",
        command: 'git commit -m "' + subject + '"',
        commit: { sha, url, subject },
      },
    };
  }
  if (kind === 6) {
    const n = 40 + (seq % 17);
    const url = harbor("pull/" + n);
    const title = (run.issueIdentifier || "Harbor") + " export";
    return {
      ...base,
      type: "tool",
      message: "opened " + url,
      payload: {
        tool: "gh",
        status: "ok",
        pr: { number: n, url, title },
        usage: { inputTokens: 210, outputTokens: 64, costCents: 3 },
      },
    };
  }
  return {
    ...base,
    type: "item.completed",
    message: "usage · see https://fable-swarm.example/runs/" + encodeURIComponent(String(run.id || "demo")),
    payload: {
      prpEvent: {
        payload: { kind: "usage", inputTokens: 500, outputTokens: 110, costUsd: 0.05 },
      },
    },
  };
}

function failedStep(run) {
  const command = "npm test -- --run " + slug(run);
  return {
    type: "tool",
    level: "error",
    stream: "stderr",
    message: (run.error || "run failed") + "\nbash " + command,
    payload: { tool: "bash", status: "failed", command, exitCode: 1 },
  };
}

function runningStep(run, seq) {
  const command = "npm test -- --run " + slug(run);
  return {
    type: "tool.execution.started",
    level: "info",
    stream: "stdout",
    message: "bash " + command,
    payload: {
      toolName: "bash",
      toolCallId: String(run.id || "run") + ":live:" + seq,
      status: "started",
      command,
      usage: { inputTokens: 180, outputTokens: 24 },
    },
  };
}

function lineFor(run, seq, last) {
  if (last && run.status === "failed") return failedStep(run);
  if (last && ACTIVE.has(run.status)) return runningStep(run, seq);
  const step = makeStep(run, seq);
  if (!last && seq > 0 && seq % 11 === 0 && step.type !== "step") {
    return { ...step, level: "warn", stream: "stderr", message: "warn · " + step.message };
  }
  return step;
}

function pushLog(store, run, spec, at) {
  const list = store.liveLogs[run.id] || (store.liveLogs[run.id] = []);
  const prev = list.length ? list[list.length - 1].seq : -1;
  const row = {
    runId: run.id,
    agentId: run.agentId,
    seq: prev + 1,
    type: spec.type,
    stream: spec.stream,
    level: spec.level,
    message: spec.message,
    at,
  };
  if (spec.payload && typeof spec.payload === "object") row.payload = spec.payload;
  list.push(row);
  if (list.length > 200) list.splice(0, list.length - 160);
}

function seedDemoLogs(store) {
  store.liveLogs = {};
  for (const run of store.runs) {
    const n = 8;
    const t0 = new Date(run.startedAt || run.createdAt).getTime();
    const t1 = new Date(run._stuck ? (run.lastOutputAt || run.startedAt) : (run.finishedAt || run.lastOutputAt || Date.now())).getTime();
    for (let i = 0; i < n; i++) pushLog(store, run, lineFor(run, i, i === n - 1), new Date(t0 + ((Math.max(t0, t1) - t0) * i) / Math.max(1, n - 1)).toISOString());
    run._logAt = run._stuck ? 0 : Date.now();
  }
}

function appendDemoLog(store, run) {
  const list = store.liveLogs[run.id] || [];
  const spec = lineFor(run, list.reduce((m, row) => Math.max(m, row.seq), -1) + 1, false);
  if (ACTIVE.has(run.status) && spec.payload && spec.payload.status !== "failed" && spec.level !== "error") {
    spec.payload = { ...spec.payload, status: "running" };
  }
  pushLog(store, run, spec, new Date().toISOString());
}

const HANDOFF_SCRIPT = [
  { from: "agt-nova", to: "agt-quill", issue: "iss-103", kind: "delegation" },
  { from: "agt-quill", to: "agt-bramble", issue: "iss-104", kind: "subtask" },
  { from: "agt-juniper", to: "agt-kip", issue: "iss-111", kind: "subtask" },
  { from: "agt-kip", to: "agt-sable", issue: "iss-114", kind: "review" },
  { from: "agt-sable", to: "agt-juniper", issue: "iss-113", kind: "review" },
  { from: "agt-moss", to: "agt-tide", issue: "iss-120", kind: "handoff" },
  { from: "agt-nova", to: "agt-juniper", issue: "iss-125", kind: "delegation" },
  { from: "agt-bramble", to: "agt-quill", issue: "iss-107", kind: "handoff" },
];

function handoffFromSpec(store, spec, at) {
  const issue = store.issues.find((i) => i.id === spec.issue) || store.issues[0];
  return {
    id: "hof-" + String(++store.handoffSeq).padStart(4, "0"),
    fromAgentId: spec.from,
    toAgentId: spec.to,
    issueId: issue?.id || null,
    issueIdentifier: issue?.identifier || null,
    title: issue?.title || "",
    kind: spec.kind,
    at,
  };
}

function seedHandoffs(store) {
  const ages = [200, 130, 70, 45, 28, 16, 8];
  store.handoffs = HANDOFF_SCRIPT.slice(0, ages.length).map((spec, i) => handoffFromSpec(store, spec, new Date(Date.now() - ages[i] * 60000).toISOString()));
  store.handoffs.forEach((h, i) => {
    store.activity.push({
      id: "act-hof-" + String(i + 1).padStart(3, "0"),
      actorType: "agent",
      actorId: h.fromAgentId,
      action: h.kind === "review" ? "issue.review_requested" : h.kind === "subtask" ? "issue.subtask_created" : "issue.delegated",
      entityType: "issue",
      entityId: h.issueId,
      agentId: h.toAgentId,
      runId: null,
      details: { fromAgentId: h.fromAgentId, toAgentId: h.toAgentId, issueId: h.issueId, kind: h.kind, identifier: h.issueIdentifier, title: h.title },
      createdAt: h.at,
    });
  });
}

export function currentDemoHandoffs(store) {
  const derived = deriveHandoffs({
    activity: store.activity,
    issues: store.issues,
    agents: store.agents,
    relations: store.relations,
  });
  return mergeHandoffs(store.handoffs || [], derived);
}

export function triggerDemoHandoff(store) {
  const spec = HANDOFF_SCRIPT[store.handoffSeq % HANDOFF_SCRIPT.length];
  const row = handoffFromSpec(store, spec, new Date().toISOString());
  store.handoffs.unshift(row);
  if (store.handoffs.length > 40) store.handoffs.length = 40;
  pushActivity(store, {
    actorType: "agent",
    actorId: row.fromAgentId,
    action: "issue.delegated",
    entityType: "issue",
    entityId: row.issueId,
    agentId: row.toAgentId,
    runId: null,
    details: { fromAgentId: row.fromAgentId, toAgentId: row.toAgentId, issueId: row.issueId, kind: row.kind, identifier: row.issueIdentifier, title: row.title },
  });
  return row;
}

export function triggerDemoStuck(store) {
  let run = store.runs.find((r) => ACTIVE.has(r.status) && !r._stuck);
  if (!run) {
    const agent = store.agents.find((a) => a.id === "agt-bramble") || store.agents[0];
    const issue = store.issues.find((i) => i.assigneeAgentId === agent.id && !["done", "cancelled"].includes(i.status)) || null;
    run = makeRun(store, agent, issue);
    store.runs.unshift(run);
    seedOneLog(store, run);
  }
  run._stuck = true;
  run.liveness = "stuck";
  run.status = "running";
  run.finishedAt = null;
  run.lastOutputAt = new Date(Date.now() - 42 * 60000).toISOString();
  if (run.startedAt && new Date(run.startedAt).getTime() > Date.now() - 48 * 60000) {
    run.startedAt = new Date(Date.now() - 48 * 60000).toISOString();
  }
  pushActivity(store, { action: "run.stuck", entityType: "heartbeat_run", entityId: run.id, agentId: run.agentId, runId: run.id, details: { reason: "no output" } });
  return publicRun(run);
}

function seedOneLog(store, run) {
  pushLog(store, run, lineFor(run, 0, false), new Date().toISOString());
  run._logAt = Date.now();
}

function makeIssue(n, projectId, title, status, priority, assigneeAgentId, parentN, description) {
  const now = Date.now();
  const created = now - (30 - Math.min(n - 100, 29)) * 5 * 3600000;
  return {
    id: "iss-" + n,
    identifier: "DEMO-" + n,
    title,
    description: description || "",
    status,
    priority,
    projectId,
    parentId: parentN ? "iss-" + parentN : null,
    assigneeAgentId,
    startedAt: ["in_progress", "in_review", "done"].includes(status) ? iso(created + 3600000) : null,
    completedAt: status === "done" ? iso(now - (n % 9) * 3600000) : null,
    createdAt: iso(created),
    updatedAt: iso(now - (n % 12) * 17 * 60000),
  };
}

function buildHistory(agents, now) {
  const rand = mulberry32(0xc0ffee);
  const events = [];
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const todayMs = dayStart.getTime();
  const models = ["grok-4.6", "grok-4.6", "grok-4.1-fast"];
  for (let day = 2; day <= 29; day++) {
    for (const agent of agents) {
      if (rand() < 0.22) continue;
      const input = Math.round(8000 + rand() * 90000);
      const output = Math.round(2000 + rand() * 28000);
      const cents = Math.round(input * 0.00035 + output * 0.0014);
      const hour = 8 + Math.floor(rand() * 10);
      events.push({
        agentId: agent.id,
        agentName: agent.name,
        model: models[Math.floor(rand() * models.length)],
        inputTokens: input,
        outputTokens: output,
        tokens: input + output,
        costCents: cents,
        at: todayMs - day * 86400000 + hour * 3600000,
        runId: null,
      });
    }
  }
  return events;
}

function makeStoredRun(partial) {
  return {
    error: null,
    exitCode: partial.status === "succeeded" ? 0 : partial.status === "failed" ? 1 : null,
    liveness: partial.status === "running" || partial.status === "queued" ? "running" : "finished",
    source: "on_demand",
    model: "grok-4.6",
    _tickAt: Date.now(),
    ...partial,
  };
}

export function createDemoStore() {
  const now = Date.now();
  const agents = [
    { id: "agt-nova", name: "Nova Hale", role: "ceo", title: "Swarm lead", reportsTo: null, rawStatus: "idle", model: "grok-4.6", cwd: "/work/atlas-relay", budgetCents: 120000, capabilities: "orchestration, review", pauseReason: null, pausedAt: null, errorReason: null },
    { id: "agt-quill", name: "Quill Voss", role: "pm", title: "Narrative", reportsTo: "agt-nova", rawStatus: "idle", model: "grok-4.6", cwd: "/work/atlas-relay", budgetCents: 60000, capabilities: "writing, briefing", pauseReason: null, pausedAt: null, errorReason: null },
    { id: "agt-bramble", name: "Bramble Keene", role: "researcher", title: "Research", reportsTo: "agt-quill", rawStatus: "idle", model: "grok-4.6", cwd: "/work/atlas-relay", budgetCents: 60000, capabilities: "research, citations", pauseReason: null, pausedAt: null, errorReason: null },
    { id: "agt-sable", name: "Sable Orth", role: "reviewer", title: "Reviewer", reportsTo: "agt-nova", rawStatus: "error", model: "grok-4.6", cwd: "/work/lumen-forge", budgetCents: 40000, capabilities: "review, rubrics", pauseReason: null, pausedAt: null, errorReason: "review adapter aborted: rubric file not in the workspace" },
    { id: "agt-juniper", name: "Juniper Vale", role: "designer", title: "Design lead", reportsTo: "agt-nova", rawStatus: "idle", model: "grok-4.6", cwd: "/work/lumen-forge", budgetCents: 70000, capabilities: "design, tokens", pauseReason: null, pausedAt: null, errorReason: null },
    { id: "agt-kip", name: "Kip Marrow", role: "engineer", title: "Implementer", reportsTo: "agt-juniper", rawStatus: "idle", model: "grok-4.6", cwd: "/work/lumen-forge", budgetCents: 90000, capabilities: "code, tests", pauseReason: null, pausedAt: null, errorReason: null },
    { id: "agt-moss", name: "Moss Ellery", role: "engineer", title: "Index lead", reportsTo: "agt-nova", rawStatus: "idle", model: "grok-4.1-fast", cwd: "/work/harbor-index", budgetCents: 80000, capabilities: "indexing, schema", pauseReason: null, pausedAt: null, errorReason: null },
    { id: "agt-tide", name: "Tide Rowan", role: "ops", title: "Ops", reportsTo: "agt-moss", rawStatus: "paused", model: "grok-4.1-fast", cwd: "/work/harbor-index", budgetCents: 50000, capabilities: "ops, restore", pauseReason: "Paused by the board during the shard incident", pausedAt: iso(now - 20 * 60000), errorReason: null },
  ];
  for (const a of agents) a.lastHeartbeatAt = iso(now - (agents.indexOf(a) + 1) * 7 * 60000);

  const projects = [
    { id: "proj-atlas", name: "Atlas Relay", description: "Narrative relay that turns research notes into a weekly swarm digest.", status: "active", color: "#ff5500", leadAgentId: "agt-nova", pausedAt: null, workspaces: [{ id: "ws-atlas", name: "atlas-relay", repoUrl: "https://git.example.invalid/fable/atlas-relay.git", ref: "main" }] },
    { id: "proj-lumen", name: "Lumen Forge", description: "Design-token forge: exporter, fixtures, and empty-state art.", status: "active", color: "#38bdf8", leadAgentId: "agt-juniper", pausedAt: null, workspaces: [{ id: "ws-lumen", name: "lumen-forge", repoUrl: "https://git.example.invalid/fable/lumen-forge.git", ref: "main" }] },
    { id: "proj-harbor", name: "Harbor Index", description: "Catalog index over a fictional sample corpus, with a nightly compaction report.", status: "active", color: "#3ddc97", leadAgentId: "agt-moss", pausedAt: null, workspaces: [{ id: "ws-harbor", name: "harbor-index", repoUrl: "https://git.example.invalid/fable/harbor-index.git", ref: "main" }] },
  ];

  const A = "proj-atlas";
  const L = "proj-lumen";
  const H = "proj-harbor";
  const issues = [
    makeIssue(101, A, "Draft relay topology brief", "done", "high", "agt-quill", null, "Map how notes move from research to the weekly digest."),
    makeIssue(102, A, "Map stakeholder questions", "done", "medium", "agt-bramble", 101, ""),
    makeIssue(103, A, "Write launch narrative", "in_progress", "high", "agt-quill", null, "Open with the digest promise, then the three project beats."),
    makeIssue(104, A, "Fact-check harbor citations", "in_review", "medium", "agt-bramble", null, ""),
    makeIssue(105, A, "Source archive access", "blocked", "high", "agt-bramble", null, "Waiting on a read-only key for the sample archive."),
    makeIssue(106, A, "Review narrative tone", "in_review", "medium", "agt-sable", null, ""),
    makeIssue(107, A, "Publish weekly swarm digest", "todo", "low", "agt-quill", null, ""),
    makeIssue(108, A, "Triage overnight failures", "todo", "urgent", "agt-nova", null, ""),
    makeIssue(109, A, "Archive closed threads", "backlog", "low", "agt-tide", null, ""),
    makeIssue(110, L, "Spec forge color tokens", "done", "medium", "agt-juniper", null, ""),
    makeIssue(111, L, "Implement token exporter", "in_progress", "high", "agt-kip", 110, "Emit CSS variables and a JSON snapshot."),
    makeIssue(112, L, "Fix exporter rounding bug", "blocked", "critical", "agt-kip", null, "Half-up rounding drifts the alpha channel."),
    makeIssue(113, L, "Design empty-state illustrations", "in_progress", "medium", "agt-juniper", null, ""),
    makeIssue(114, L, "Review exporter PR", "in_review", "high", "agt-sable", null, ""),
    makeIssue(115, L, "Add snapshot fixtures", "todo", "medium", "agt-kip", 111, ""),
    makeIssue(116, L, "Write component usage notes", "backlog", "low", "agt-quill", null, ""),
    makeIssue(117, L, "Perf pass on preview canvas", "todo", "high", "agt-kip", null, ""),
    makeIssue(118, H, "Index catalog schema", "done", "medium", "agt-moss", null, ""),
    makeIssue(119, H, "Ingest sample corpus", "in_progress", "high", "agt-moss", null, ""),
    makeIssue(120, H, "Retry failed shard 14", "blocked", "high", "agt-tide", null, "Checksum mismatch on the fictional shard."),
    makeIssue(121, H, "Dashboard latency budget", "in_review", "medium", "agt-tide", null, ""),
    makeIssue(122, H, "Document restore drill", "todo", "low", "agt-tide", null, ""),
    makeIssue(123, H, "Cross-link atlas entities", "in_progress", "medium", "agt-bramble", null, ""),
    makeIssue(124, H, "Nightly compaction report", "backlog", "low", "agt-moss", null, ""),
    makeIssue(125, L, "Cut release candidate notes", "todo", "urgent", "agt-juniper", null, ""),
  ];

  const relations = [
    { issueId: "iss-112", relatedIssueId: "iss-111", type: "blocks" },
    { issueId: "iss-105", relatedIssueId: "iss-104", type: "blocks" },
    { issueId: "iss-120", relatedIssueId: "iss-119", type: "blocks" },
  ];

  const rand = mulberry32(0xa11a5);
  const runs = [];
  const fillerAgents = agents;
  for (let i = 0; i < 36; i++) {
    const agent = fillerAgents[i % fillerAgents.length];
    const owned = issues.filter((x) => x.assigneeAgentId === agent.id);
    const issue = owned[i % owned.length];
    const start = now - 23 * 3600000 + (i / 35) * 20 * 3600000;
    const dur = (3 + rand() * 18) * 60000;
    let status = "succeeded";
    // Early failures and cancels only, so a later success clears them from the inbox.
    // Sable and Tide get a newer unresolved failure appended below.
    if (i < 18 && i % 17 === 0) status = "cancelled";
    else if (i < 18 && i % 13 === 0) status = "failed";
    const input = Math.round(4000 + rand() * 70000);
    const output = Math.round(1200 + rand() * 22000);
    runs.push(makeStoredRun({
      id: "run-" + String(i + 1).padStart(4, "0"),
      agentId: agent.id,
      issueId: issue.id,
      projectId: issue.projectId,
      issueIdentifier: issue.identifier,
      issueTitle: issue.title,
      status,
      source: i % 5 === 0 ? "schedule" : "on_demand",
      startedAt: iso(start),
      finishedAt: iso(start + dur),
      createdAt: iso(start - 1500),
      lastOutputAt: iso(start + dur - 500),
      error: status === "failed" ? "checker exited 1: fixture corpus missing" : null,
      inputTokens: input,
      outputTokens: output,
      costCents: Math.round(input * 0.0004 + output * 0.0016),
      model: i % 4 === 0 ? "grok-4.1-fast" : "grok-4.6",
    }));
  }

  const special = [
    { id: "run-0037", agentId: "agt-sable", issueId: "iss-114", status: "failed", ageMin: 50, durMin: 12, error: "review adapter aborted: rubric file not in the workspace", model: "grok-4.6" },
    { id: "run-0038", agentId: "agt-tide", issueId: "iss-120", status: "failed", ageMin: 28, durMin: 9, error: "shard 14 checksum mismatch", model: "grok-4.1-fast" },
    { id: "run-0039", agentId: "agt-kip", issueId: "iss-111", status: "running", ageMin: 6, durMin: 0, error: null, model: "grok-4.6" },
    { id: "run-0040", agentId: "agt-bramble", issueId: "iss-123", status: "running", ageMin: 3, durMin: 0, error: null, model: "grok-4.6" },
    { id: "run-0041", agentId: "agt-moss", issueId: "iss-119", status: "running", ageMin: 48, durMin: 0, error: null, model: "grok-4.1-fast", stuck: true, silentMin: 42 },
  ];
  for (const s of special) {
    const issue = issues.find((i) => i.id === s.issueId);
    const start = now - s.ageMin * 60000;
    const running = s.status === "running";
    const input = running ? 2400 : 18000;
    const output = running ? 900 : 6000;
    runs.push(makeStoredRun({
      id: s.id,
      agentId: s.agentId,
      issueId: issue.id,
      projectId: issue.projectId,
      issueIdentifier: issue.identifier,
      issueTitle: issue.title,
      status: s.status,
      startedAt: iso(start),
      finishedAt: running ? null : iso(start + s.durMin * 60000),
      createdAt: iso(start - 800),
      lastOutputAt: iso(running ? now - (s.stuck ? (s.silentMin || 42) * 60000 : 4000) : start + s.durMin * 60000),
      error: s.error,
      liveness: s.stuck ? "stuck" : (running ? "running" : "finished"),
      _stuck: Boolean(s.stuck),
      inputTokens: input,
      outputTokens: output,
      costCents: running ? 8 : Math.round(input * 0.0004 + output * 0.0016),
      model: s.model,
    }));
  }

  const activity = [];
  const recent = [...runs].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 24);
  recent.forEach((run, idx) => {
    const agent = agents.find((a) => a.id === run.agentId);
    activity.push({
      id: "act-" + String(idx + 1).padStart(3, "0"),
      actorType: "agent",
      actorId: run.agentId,
      action: run.status === "running" ? "heartbeat.started" : "heartbeat." + run.status,
      entityType: "heartbeat_run",
      entityId: run.id,
      agentId: run.agentId,
      runId: run.id,
      details: { agent: agent?.name, issue: run.issueIdentifier },
      createdAt: run.finishedAt || run.startedAt,
    });
  });

  const approvals = [
    { id: "appr-1", type: "tool_access", status: "pending", agentId: "agt-kip", payload: { summary: "Shell access so Kip can run the token exporter checks" }, createdAt: iso(now - 18 * 60000), decisionNote: null },
    { id: "appr-2", type: "budget", status: "pending", agentId: "agt-juniper", payload: { summary: "Raise the monthly art budget by $40" }, createdAt: iso(now - 42 * 60000), decisionNote: null },
    { id: "appr-3", type: "hire_agent", status: "pending", agentId: "agt-nova", payload: { summary: "Provision a research sub-agent for Harbor Index" }, createdAt: iso(now - 95 * 60000), decisionNote: null },
  ];

  const comments = {
    "iss-111": [
      { id: "c-111-1", body: "Exporter emits CSS variables. Alpha still rounds half-up — leaving the fixture red until the bug is unblocked.", author: "Kip Marrow", authorType: "agent", createdAt: iso(now - 15 * 60000) },
    ],
    "iss-103": [
      { id: "c-103-1", body: "Opening section is in. Need the Harbor beat before this can go to review.", author: "Quill Voss", authorType: "agent", createdAt: iso(now - 40 * 60000) },
    ],
    "iss-120": [
      { id: "c-120-1", body: "Shard 14 checksum does not match the manifest. Paused ops until the board says retry.", author: "Tide Rowan", authorType: "agent", createdAt: iso(now - 30 * 60000) },
    ],
  };

  const store = {
    agents,
    projects,
    issues,
    relations,
    runs,
    activity,
    approvals,
    comments,
    historyEvents: buildHistory(agents, now),
    issueSeq: 125,
    runSeq: 41,
    actSeq: activity.length,
    commentSeq: 10,
    liveLogs: {},
    handoffs: [],
    handoffSeq: 0,
    _nextHandoffAt: Date.now() + 22000,
  };
  seedHandoffs(store);
  seedDemoLogs(store);
  return store;
}

export function tickDemo(store) {
  const now = Date.now();
  for (const run of store.runs) {
    if (!ACTIVE.has(run.status) || run._stuck) continue;
    const last = run._tickAt || now;
    const dt = Math.min(5, (now - last) / 1000);
    run._tickAt = now;
    if (dt <= 0) continue;
    run.outputTokens += Math.round(70 * dt);
    run.inputTokens += Math.round(22 * dt);
    run.costCents = Math.round((run.costCents + 0.18 * dt) * 100) / 100;
    run.lastOutputAt = iso(now);
    const agent = store.agents.find((a) => a.id === run.agentId);
    if (agent) agent.lastHeartbeatAt = run.lastOutputAt;
    if (now - (run._logAt || 0) > 2500) {
      run._logAt = now;
      appendDemoLog(store, run);
    }
  }
  if (now >= (store._nextHandoffAt || Infinity)) {
    store._nextHandoffAt = now + 22000;
    triggerDemoHandoff(store);
  }
}

function pushActivity(store, row) {
  store.activity.unshift({
    id: "act-" + String(++store.actSeq).padStart(3, "0"),
    actorType: "user",
    actorId: "board",
    details: null,
    createdAt: new Date().toISOString(),
    ...row,
  });
  if (store.activity.length > 60) store.activity.length = 60;
}

function addComment(store, issueId, body, author) {
  const list = store.comments[issueId] || (store.comments[issueId] = []);
  list.push({
    id: "c-" + (++store.commentSeq),
    body,
    author: author || "Board",
    authorType: author && author !== "Board" ? "agent" : "user",
    createdAt: new Date().toISOString(),
  });
}

function makeRun(store, agent, issue) {
  const now = new Date().toISOString();
  return makeStoredRun({
    id: "run-" + String(++store.runSeq).padStart(4, "0"),
    agentId: agent.id,
    issueId: issue?.id || null,
    projectId: issue?.projectId || null,
    issueIdentifier: issue?.identifier || null,
    issueTitle: issue?.title || null,
    status: "running",
    source: "on_demand",
    startedAt: now,
    finishedAt: null,
    createdAt: now,
    lastOutputAt: now,
    error: null,
    exitCode: null,
    inputTokens: 160,
    outputTokens: 40,
    costCents: 1,
    model: agent.model || "grok-4.6",
    _tickAt: Date.now(),
  });
}

function wakeAgent(store, id, { forceNew = false, issue = null } = {}) {
  const agent = must(store.agents, id, "agent");
  agent.rawStatus = "idle";
  agent.pauseReason = null;
  agent.pausedAt = null;
  agent.errorReason = null;
  agent.lastHeartbeatAt = new Date().toISOString();
  let run = store.runs.find((r) => r.agentId === id && ACTIVE.has(r.status));
  if (!run || forceNew) {
    const iss = issue || store.issues.find((i) => i.assigneeAgentId === id && !["done", "cancelled"].includes(i.status)) || null;
    if (iss && ["todo", "backlog", "blocked"].includes(iss.status)) {
      iss.status = "in_progress";
      iss.startedAt = iss.startedAt || new Date().toISOString();
      iss.updatedAt = new Date().toISOString();
    }
    run = makeRun(store, agent, iss);
    store.runs.unshift(run);
    seedOneLog(store, run);
  }
  pushActivity(store, { action: "agent.woke", entityType: "agent", entityId: id, agentId: id, runId: run.id });
  return { agentId: id, runId: run.id, status: "running" };
}

function publicIssue(i) {
  return {
    id: i.id, identifier: i.identifier, title: i.title, description: i.description || "", status: i.status, priority: i.priority,
    projectId: i.projectId, parentId: i.parentId, assigneeAgentId: i.assigneeAgentId,
    startedAt: i.startedAt, completedAt: i.completedAt, createdAt: i.createdAt, updatedAt: i.updatedAt,
  };
}

function publicRun(r) {
  return {
    id: r.id, agentId: r.agentId, issueId: r.issueId, projectId: r.projectId,
    issueIdentifier: r.issueIdentifier, issueTitle: r.issueTitle,
    status: r.status, source: r.source, startedAt: r.startedAt, finishedAt: r.finishedAt, createdAt: r.createdAt,
    lastOutputAt: r.lastOutputAt, error: r.error, exitCode: r.exitCode, liveness: r.liveness,
    inputTokens: Math.round(r.inputTokens || 0), outputTokens: Math.round(r.outputTokens || 0),
    costCents: Math.round((r.costCents || 0) * 100) / 100, model: r.model || null,
  };
}

export function deleteDemoIssue(store, issueId) {
  const issue = (store.issues || []).find((x) => x.id === issueId);
  if (!issue) fail(404, "issue not found");
  if (issue.status === "in_progress") fail(409, "cannot delete an in-progress issue");
  const active = (store.runs || []).some((r) => r.issueId === issueId && ["running", "queued", "starting"].includes(r.status));
  if (active) fail(409, "cannot delete an issue with an active run");
  store.issues = store.issues.filter((x) => x.id !== issueId);
  return { id: issueId };
}

export function createDemoIssue(store, input) {
  const title = String(input.title || "").trim();
  if (!title) fail(400, "title required");
  if (title.length > 300) fail(400, "title too long");
  const description = String(input.description || "").slice(0, 8000);
  const projectId = input.projectId || null;
  const assigneeAgentId = input.assigneeAgentId || null;
  if (projectId && !store.projects.some((p) => p.id === projectId)) fail(400, "unknown project");
  if (assigneeAgentId && !store.agents.some((a) => a.id === assigneeAgentId)) fail(400, "unknown assignee");
  const priority = input.priority ? (PRIOS.includes(input.priority) ? input.priority : null) : "medium";
  if (!priority) fail(400, "bad priority");
  const status = input.status ? (STATUSES.includes(input.status) ? input.status : null) : "todo";
  if (!status) fail(400, "bad status");
  const n = ++store.issueSeq;
  const now = new Date().toISOString();
  const issue = {
    id: "iss-" + n,
    identifier: "DEMO-" + n,
    title,
    description,
    status,
    priority,
    projectId,
    parentId: null,
    assigneeAgentId,
    startedAt: status === "in_progress" ? now : null,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  store.issues.unshift(issue);
  pushActivity(store, { action: "issue.created", entityType: "issue", entityId: issue.id, agentId: assigneeAgentId, runId: null, details: { identifier: issue.identifier } });
  let runId = null;
  if (input.wake && assigneeAgentId) {
    const woke = wakeAgent(store, assigneeAgentId, { forceNew: true, issue });
    runId = woke.runId;
  }
  return { ...publicIssue(issue), runId };
}

export function applyDemoControl(store, { route, id, body }) {
  const path = String(route || "");
  body = body || {};
  if (path.includes("/agents/") && (path.endsWith("/wake") || path.endsWith("/heartbeat"))) return wakeAgent(store, id, {});
  if (path.includes("/agents/") && path.endsWith("/pause")) {
    const agent = must(store.agents, id, "agent");
    agent.rawStatus = "paused";
    agent.pauseReason = "Paused from Swarm dashboard";
    agent.pausedAt = new Date().toISOString();
    for (const run of store.runs) {
      if (run.agentId === id && ACTIVE.has(run.status)) {
        run.status = "cancelled";
        run.finishedAt = new Date().toISOString();
        run.liveness = "finished";
        run.exitCode = null;
      }
    }
    pushActivity(store, { action: "agent.paused", entityType: "agent", entityId: id, agentId: id, runId: null });
    return { agentId: id, status: "paused" };
  }
  if (path.includes("/agents/") && path.endsWith("/resume")) {
    const agent = must(store.agents, id, "agent");
    agent.rawStatus = "idle";
    agent.pauseReason = null;
    agent.pausedAt = null;
    pushActivity(store, { action: "agent.resumed", entityType: "agent", entityId: id, agentId: id, runId: null });
    return { agentId: id, status: "idle" };
  }
  if (path.includes("/runs/") && path.endsWith("/stop")) {
    const run = must(store.runs, id, "run");
    if (ACTIVE.has(run.status)) {
      run.status = "cancelled";
      run.finishedAt = new Date().toISOString();
      run.liveness = "finished";
    }
    pushActivity(store, { action: "run.cancelled", entityType: "heartbeat_run", entityId: id, agentId: run.agentId, runId: id });
    return { runId: id, status: run.status };
  }
  if (path.includes("/runs/") && path.endsWith("/retry")) {
    const run = must(store.runs, id, "run");
    const issue = run.issueId ? store.issues.find((i) => i.id === run.issueId) || null : null;
    const woke = wakeAgent(store, run.agentId, { forceNew: true, issue });
    pushActivity(store, { action: "run.retried", entityType: "heartbeat_run", entityId: woke.runId, agentId: run.agentId, runId: woke.runId });
    return woke;
  }
  if (path.includes("/approvals/") && path.endsWith("/approve")) {
    const approval = must(store.approvals, id, "approval");
    approval.status = "approved";
    approval.decisionNote = body.decisionNote || body.note || "Approved from Swarm dashboard";
    pushActivity(store, { action: "approval.approved", entityType: "approval", entityId: id, agentId: approval.agentId, runId: null });
    return { id, status: "approved" };
  }
  if (path.includes("/approvals/") && path.endsWith("/reject")) {
    const approval = must(store.approvals, id, "approval");
    approval.status = "rejected";
    approval.decisionNote = body.decisionNote || body.note || "Rejected from Swarm dashboard";
    pushActivity(store, { action: "approval.rejected", entityType: "approval", entityId: id, agentId: approval.agentId, runId: null });
    return { id, status: "rejected", decisionNote: approval.decisionNote };
  }
  if (path.includes("/issues/") && path.endsWith("/approve")) {
    const issue = must(store.issues, id, "issue");
    const note = body.note || "Approved from Swarm dashboard";
    issue.status = "done";
    issue.completedAt = new Date().toISOString();
    issue.updatedAt = issue.completedAt;
    addComment(store, issue.id, "✅ " + note, "Board");
    pushActivity(store, { action: "issue.approved", entityType: "issue", entityId: id, agentId: issue.assigneeAgentId, runId: null });
    return publicIssue(issue);
  }
  if (path.includes("/issues/") && path.endsWith("/steer")) {
    const issue = must(store.issues, id, "issue");
    const text = String(body.body || "").trim();
    if (!text) fail(400, "Empty steer message");
    addComment(store, issue.id, text, "Board");
    issue.updatedAt = new Date().toISOString();
    const agentId = body.agentId || null;
    let woke = null;
    if (agentId && store.agents.some((a) => a.id === agentId)) woke = wakeAgent(store, agentId, { issue });
    pushActivity(store, { action: "issue.steered", entityType: "issue", entityId: id, agentId: agentId || issue.assigneeAgentId, runId: woke?.runId || null });
    return { issueId: id, woke };
  }
  fail(404, "unknown control action");
}

function runEvents(store) {
  return store.runs.map((r) => ({
    agentId: r.agentId,
    agentName: store.agents.find((a) => a.id === r.agentId)?.name || null,
    model: r.model,
    inputTokens: r.inputTokens || 0,
    outputTokens: r.outputTokens || 0,
    tokens: (r.inputTokens || 0) + (r.outputTokens || 0),
    costCents: r.costCents || 0,
    at: r.finishedAt || r.lastOutputAt || r.startedAt || r.createdAt,
    runId: r.id,
  }));
}

export function materializeDemo(store, { authRequired = false, dailyBudgetUsd = null } = {}) {
  const runs = [...store.runs].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).map(publicRun);
  const issues = store.issues.map(publicIssue);
  const events = [...store.historyEvents, ...runEvents(store)];
  const spendByAgent = new Map();
  for (const e of events) {
    const cur = spendByAgent.get(e.agentId) || { input: 0, output: 0, cents: 0 };
    cur.input += Number(e.inputTokens || 0);
    cur.output += Number(e.outputTokens || 0);
    cur.cents += Number(e.costCents || 0);
    spendByAgent.set(e.agentId, cur);
  }

  const agents = store.agents.map((a) => {
    const activeRun = runs.find((r) => r.agentId === a.id && ACTIVE.has(r.status));
    const lastRun = runs.find((r) => r.agentId === a.id);
    const currentIssue = (activeRun?.issueId && issues.find((i) => i.id === activeRun.issueId))
      || issues.find((i) => i.assigneeAgentId === a.id && ["in_progress", "in_review"].includes(i.status))
      || issues.find((i) => i.assigneeAgentId === a.id && ["todo", "backlog", "blocked"].includes(i.status))
      || null;
    const spend = spendByAgent.get(a.id) || { input: 0, output: 0, cents: 0 };
    let status = a.rawStatus || "idle";
    if (activeRun && status !== "paused") status = "running";
    return {
      id: a.id, name: a.name, role: a.role, title: a.title, icon: null, status, rawStatus: a.rawStatus || "idle",
      reportsTo: a.reportsTo, capabilities: a.capabilities, adapterType: "grok_local",
      model: a.model || lastRun?.model || null,
      cwd: a.cwd || null,
      pauseReason: a.pauseReason, pausedAt: a.pausedAt, errorReason: a.errorReason,
      lastHeartbeatAt: a.lastHeartbeatAt,
      tokens: { input: Math.round(spend.input), output: Math.round(spend.output), cached: 0 },
      costCents: Math.round(spend.cents),
      budgetCents: a.budgetCents,
      activeRunId: activeRun?.id || null,
      activeRunStartedAt: activeRun?.startedAt || activeRun?.createdAt || null,
      lastRunId: lastRun?.id || null,
      lastRunStatus: lastRun?.status || null,
      currentIssue: currentIssue ? { id: currentIssue.id, identifier: currentIssue.identifier, title: currentIssue.title, status: currentIssue.status, projectId: currentIssue.projectId } : null,
      projectIds: [...new Set(issues.filter((i) => i.assigneeAgentId === a.id && i.projectId).map((i) => i.projectId))],
      runsTotal: runs.filter((r) => r.agentId === a.id).length,
      updatedAt: a.lastHeartbeatAt,
    };
  });

  const analytics = buildAnalytics(events, { dailyBudgetUsd });
  for (const row of analytics.byAgent) {
    row.name = agents.find((a) => a.id === row.agentId)?.name || row.name || row.agentId;
  }
  attachBudgets(agents, events, {
    hints: {
      // Tight sandbox caps so the inbox shows a warning without credentials.
      "agt-kip": { dailyUsd: 0.05 },
      "agt-sable": { monthlyUsd: 8 },
    },
  });
  annotateStuck(runs, agents);
  const handoffs = currentDemoHandoffs(store);
  const approvals = store.approvals.filter((a) => a.status === "pending").map((a) => ({
    id: a.id, type: a.type, status: a.status, agentId: a.agentId, payload: a.payload, createdAt: a.createdAt,
  }));
  const attention = buildAttention({ approvals, runs, issues, agents });
  const activeRuns = runs.filter((r) => ACTIVE.has(r.status)).length;
  const dayAgo = Date.now() - 86400000;

  return {
    mode: "demo",
    demo: true,
    source: "demo",
    generatedAt: new Date().toISOString(),
    paperclipUrl: null,
    controlEnabled: true,
    authRequired: Boolean(authRequired),
    dailyBudgetUsd: analytics.dailyBudgetUsd,
    company: { id: "demo-co", name: "Fable Swarm", prefix: "DEMO" },
    projects: store.projects.map((p) => ({
      id: p.id, name: p.name, description: p.description, status: p.status, color: p.color,
      leadAgentId: p.leadAgentId, pausedAt: p.pausedAt, workspaces: p.workspaces,
    })),
    agents,
    issues,
    relations: store.relations.map((r) => ({ issueId: r.issueId, relatedIssueId: r.relatedIssueId, type: r.type })),
    handoffs,
    runs,
    activity: store.activity.map((a) => ({
      id: a.id, actorType: a.actorType, actorId: a.actorId, action: a.action, entityType: a.entityType,
      entityId: a.entityId, agentId: a.agentId, runId: a.runId, details: a.details, createdAt: a.createdAt,
    })),
    approvals,
    attention,
    analytics,
    kpis: {
      agents: agents.length,
      running: agents.filter((a) => a.status === "running").length,
      paused: agents.filter((a) => a.rawStatus === "paused").length,
      errors: agents.filter((a) => a.rawStatus === "error" || a.status === "error").length,
      activeRuns,
      runs24h: runs.filter((r) => new Date(r.createdAt).getTime() > dayAgo).length,
      issuesOpen: issues.filter((i) => !["done", "cancelled"].includes(i.status)).length,
      issuesDone: issues.filter((i) => i.status === "done").length,
      tokens: agents.reduce((s, a) => s + a.tokens.input + a.tokens.output, 0),
      costCents: agents.reduce((s, a) => s + a.costCents, 0),
      pendingApprovals: approvals.length,
    },
  };
}

export function demoLogs(store, runIds) {
  const want = new Set((runIds || []).filter(Boolean));
  const out = [];
  for (const run of store.runs) {
    if (want.size && !want.has(run.id)) continue;
    const live = store.liveLogs?.[run.id];
    if (live?.length) {
      out.push(...live);
      continue;
    }
    const n = 8;
    const t0 = new Date(run.startedAt || run.createdAt).getTime();
    const t1 = new Date(run.finishedAt || run.lastOutputAt || Date.now()).getTime();
    const span = Math.max(1, t1 - t0);
    for (let i = 0; i < n; i++) {
      const spec = lineFor(run, i, i === n - 1);
      const row = {
        runId: run.id, agentId: run.agentId, seq: i, type: spec.type,
        stream: spec.stream, level: spec.level, message: spec.message,
        at: new Date(t0 + (span * i) / Math.max(1, n - 1)).toISOString(),
      };
      if (spec.payload && typeof spec.payload === "object") row.payload = spec.payload;
      out.push(row);
    }
  }
  out.sort((a, b) => new Date(a.at) - new Date(b.at) || a.seq - b.seq);
  return out;
}

export function demoHistory(store, hours = 24) {
  const now = Date.now();
  const from = now - hours * 3600000;
  const runs = store.runs.map(publicRun).filter((r) => {
    const start = new Date(r.startedAt || r.createdAt || 0).getTime();
    const end = new Date(r.finishedAt || r.lastOutputAt || now).getTime();
    return end >= from && start <= now + 1000;
  }).map((r) => ({
    id: r.id, agentId: r.agentId, issueId: r.issueId, issueIdentifier: r.issueIdentifier,
    status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt, lastOutputAt: r.lastOutputAt,
  }));
  const handoffs = currentDemoHandoffs(store).filter((h) => new Date(h.at || 0).getTime() >= from);
  const costs = [];
  for (const run of store.runs) {
    const at = run.finishedAt || run.lastOutputAt || run.startedAt;
    if (!at || new Date(at).getTime() < from) continue;
    costs.push({
      agentId: run.agentId,
      at,
      costCents: run.costCents || 0,
      tokens: Math.round((run.inputTokens || 0) + (run.outputTokens || 0)),
    });
  }
  return {
    hours,
    from: new Date(from).toISOString(),
    to: new Date(now).toISOString(),
    generatedAt: new Date(now).toISOString(),
    runs,
    handoffs,
    costs,
  };
}

export function demoComments(store, issueId) {
  return (store.comments[issueId] || []).map((c) => ({
    id: c.id, body: c.body, authorType: c.authorType || "agent", author: c.author || "Board", createdAt: c.createdAt,
  }));
}

// Picks the active SwarmAdapter. SWARM_FORCE_DEMO=1 still forces the sandbox.
// auto (default): Paperclip when its database is configured, otherwise local when
// local-agents.json has agents or SWARM_LOCAL_ENABLED=1, otherwise the demo sandbox.
import { createAdapter } from "./base.js";
import { createLocalCliAdapter } from "./localCli.js";
import {
  pool, pc, uuid, optId, loadPaperclipState, fetchLogs,
  PAPERCLIP_API_URL, PAPERCLIP_API_KEY,
} from "./paperclip.js";
import {
  tickDemo, materializeDemo, demoLogs, applyDemoControl, createDemoIssue,
} from "./demo.js";
import { readJson, writeJson } from "../store/data-dir.js";
import { DASHBOARD_PASSWORD, DAILY_BUDGET_USD, FORCE_DEMO, SWARM_ADAPTER, SWARM_LOCAL_ENABLED } from "../config.js";

const MODES = new Set(["auto", "paperclip", "local", "demo"]);
const MODE_FILE = "adapter-mode.json";

let registry = null;

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  throw e;
}

function paperclipConfigured() {
  return Boolean(pool);
}

function localAgentsConfigured() {
  if (SWARM_LOCAL_ENABLED) return true;
  const raw = readJson("local-agents.json", null);
  const agents = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.agents) ? raw.agents : []);
  return agents.some((agent) => agent && agent.repoPath);
}

export function configuredMode() {
  if (FORCE_DEMO) return "demo";
  const override = readJson(MODE_FILE, null);
  const raw = String(override?.mode || SWARM_ADAPTER || "auto").trim().toLowerCase();
  return MODES.has(raw) ? raw : "auto";
}

export function resolveAdapterId() {
  const mode = configuredMode();
  if (mode === "demo") return "demo";
  if (mode === "paperclip") return "paperclip";
  if (mode === "local") return "local";
  if (paperclipConfigured()) return "paperclip";
  if (localAgentsConfigured()) return "local";
  return "demo";
}

export function setAdapterMode(mode) {
  const next = String(mode || "").trim().toLowerCase();
  if (!MODES.has(next)) fail(400, "adapter must be auto, paperclip, local, or demo");
  if (FORCE_DEMO && next !== "demo") fail(409, "SWARM_FORCE_DEMO=1 forces the demo sandbox");
  if (next === "paperclip" && !paperclipConfigured()) fail(409, "Paperclip is not configured (DATABASE_URL missing)");
  writeJson(MODE_FILE, { mode: next });
  return { mode: next, active: resolveAdapterId() };
}

function createPaperclipAdapter(memory) {
  return createAdapter({
    id: "paperclip",
    label: "Paperclip",
    isAvailable() { return paperclipConfigured(); },
    getSnapshot() { return loadPaperclipState(); },
    async getRunLog(runId, opts = {}) {
      const since = {};
      if (opts?.sinceSeq != null) since[runId] = opts.sinceSeq;
      return fetchLogs(runId ? [runId] : [], since);
    },
    async wakeAgent(agentId, opts = {}) {
      if (!uuid(agentId)) fail(400, "bad id");
      return pc("POST", "/agents/" + agentId + "/wakeup", {
        source: "on_demand",
        triggerDetail: "manual",
        reason: opts.reason || "Swarm dashboard: wake",
        payload: opts.issueId ? { issueId: opts.issueId } : undefined,
      });
    },
    async pauseAgent(agentId) {
      if (!uuid(agentId)) fail(400, "bad id");
      return pc("POST", "/agents/" + agentId + "/pause", {});
    },
    async resumeAgent(agentId) {
      if (!uuid(agentId)) fail(400, "bad id");
      return pc("POST", "/agents/" + agentId + "/resume", {});
    },
    async stopRun(runId) {
      if (!uuid(runId)) fail(400, "bad id");
      return pc("POST", "/heartbeat-runs/" + runId + "/cancel", {});
    },
    async retryRun(runId) {
      const run = (memory.state?.runs || []).find((row) => row.id === runId);
      if (!run?.agentId) fail(404, "run not found");
      if (!uuid(run.agentId)) fail(400, "bad agent id");
      return pc("POST", "/agents/" + run.agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: retry run" });
    },
    async steerAgent(agentId, message, opts = {}) {
      const text = String(message || "").trim();
      if (!text) fail(400, "Empty steer message");
      if (!opts.issueId || !uuid(opts.issueId)) fail(400, "bad issue id");
      // A board comment on an assigned issue already wakes its agent in Paperclip;
      // the extra wakeup created a duplicate run without an issue.
      return pc("POST", "/issues/" + opts.issueId + "/comments", { body: text });
    },
    async createTask(payload = {}) {
      const title = String(payload.title || "").trim();
      if (!title) fail(400, "title required");
      const companyId = memory.state?.company?.id;
      if (!companyId || !uuid(companyId)) fail(503, "company unknown");
      const body = {
        title,
        description: String(payload.description || "").slice(0, 8000),
        priority: payload.priority || "medium",
        status: payload.status || "todo",
      };
      const projectId = optId(payload.projectId, "projectId");
      const assigneeAgentId = optId(payload.assigneeAgentId, "assigneeAgentId");
      if (projectId) body.projectId = projectId;
      if (assigneeAgentId) body.assigneeAgentId = assigneeAgentId;
      const created = await pc("POST", "/companies/" + companyId + "/issues", body);
      // Paperclip starts an assigned issue on its own (assignment automation). An extra
      // wakeup here spawned a second, unattached run per task. Only wake when unassigned.
      if (payload.wake && !assigneeAgentId && payload.agentId && uuid(payload.agentId)) {
        try { await pc("POST", "/agents/" + payload.agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: new task" }); } catch { /* issue was created */ }
      }
      return created;
    },
    async closeIssue(issueId, status = "cancelled") {
      if (!uuid(issueId)) fail(400, "bad id");
      return pc("PATCH", "/issues/" + issueId, { status: status === "done" ? "done" : "cancelled" });
    },
    async approve(id, opts = {}) {
      if (!uuid(id)) fail(400, "bad id");
      return pc("POST", "/approvals/" + id + "/approve", { decisionNote: opts.decisionNote || opts.note || "Approved from Swarm dashboard" });
    },
    async reject(id, opts = {}) {
      if (!uuid(id)) fail(400, "bad id");
      return pc("POST", "/approvals/" + id + "/reject", { decisionNote: opts.decisionNote || opts.note || "Rejected from Swarm dashboard" });
    },
    getCapabilities() {
      return {
        control: Boolean(PAPERCLIP_API_URL && PAPERCLIP_API_KEY),
        liveLogs: true,
        worktrees: false,
        pause: true,
        steer: true,
        approvals: true,
        tasks: true,
        cli: false,
        budgets: true,
      };
    },
  });
}

function createDemoAdapter(store) {
  const demoOpts = () => ({ authRequired: Boolean(DASHBOARD_PASSWORD), dailyBudgetUsd: DAILY_BUDGET_USD });
  const call = (route, id, body) => applyDemoControl(store, { route, id, body: body || {} });
  return createAdapter({
    id: "demo",
    label: "Fable Swarm",
    isAvailable() { return true; },
    getSnapshot() {
      tickDemo(store);
      return materializeDemo(store, demoOpts());
    },
    async getRunLog(runId, opts = {}) {
      const since = opts?.sinceSeq;
      return demoLogs(store, runId ? [runId] : []).filter((row) => since == null || row.seq > since);
    },
    async wakeAgent(agentId) {
      return call("/api/control/agents/" + agentId + "/wake", agentId, {});
    },
    async pauseAgent(agentId) {
      return call("/api/control/agents/" + agentId + "/pause", agentId, {});
    },
    async resumeAgent(agentId) {
      return call("/api/control/agents/" + agentId + "/resume", agentId, {});
    },
    async stopRun(runId) {
      return call("/api/control/runs/" + runId + "/stop", runId, {});
    },
    async retryRun(runId) {
      return call("/api/control/runs/" + runId + "/retry", runId, {});
    },
    async steerAgent(agentId, message, opts = {}) {
      if (!opts.issueId) fail(400, "issueId required");
      return call("/api/control/issues/" + opts.issueId + "/steer", opts.issueId, { body: message, agentId });
    },
    async createTask(payload = {}) {
      return createDemoIssue(store, payload);
    },
    async approve(id, opts = {}) {
      return call("/api/control/approvals/" + id + "/approve", id, opts);
    },
    async reject(id, opts = {}) {
      return call("/api/control/approvals/" + id + "/reject", id, opts);
    },
    getCapabilities() {
      return {
        control: true,
        liveLogs: true,
        worktrees: false,
        pause: true,
        steer: true,
        approvals: true,
        tasks: true,
        cli: false,
        budgets: true,
      };
    },
  });
}

export function initRegistry({ demoStore, memory }) {
  const local = createLocalCliAdapter({ memory });
  registry = {
    memory,
    demoStore,
    local,
    demo: createDemoAdapter(demoStore),
    paperclip: createPaperclipAdapter(memory),
  };
  return registry;
}

export function getRegistry() {
  if (!registry) {
    const e = new Error("adapter registry is not initialized");
    e.status = 500;
    throw e;
  }
  return registry;
}

export function getActiveAdapter() {
  const id = resolveAdapterId();
  const current = getRegistry();
  if (id === "paperclip") return current.paperclip;
  if (id === "local") return current.local;
  return current.demo;
}

export function listAdapterInfo() {
  const current = getRegistry();
  return [current.paperclip, current.local, current.demo].map((adapter) => ({
    id: adapter.id,
    label: adapter.label,
    available: Boolean(adapter.isAvailable()),
  }));
}

export function adapterMeta() {
  const active = getActiveAdapter();
  let capabilities = {};
  try { capabilities = active.getCapabilities() || {}; } catch { capabilities = {}; }
  return {
    id: active.id,
    label: active.label,
    capabilities,
    availableAdapters: listAdapterInfo(),
    configured: configuredMode(),
  };
}

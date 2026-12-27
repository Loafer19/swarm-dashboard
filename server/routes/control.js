// Wake, pause, stop, retry, approvals, issue create, and steer.
import { pool, pc, uuid, optId } from "../adapters/paperclip.js";
import { applyDemoControl, createDemoIssue, materializeDemo } from "../adapters/demo.js";
import { resolveTask } from "../store/tasks.js";
import { ACTIVE } from "../store/stuck.js";
import { DASHBOARD_PASSWORD, DAILY_BUDGET_USD } from "../config.js";

export function createControl({ memory, demoStore, refresh }) {
  const ctl = (fn) => async (req, res) => {
    const id = req.params.id;
    if (!id) return res.status(400).json({ ok: false, error: "bad id" });
    if (!pool) {
      try {
        const out = applyDemoControl(demoStore, { route: req.route?.path || req.path, id, body: req.body || {} });
        res.json({ ok: true, result: out });
        setTimeout(() => refresh(true), 40);
      } catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message }); }
      return;
    }
    if (!uuid(id)) return res.status(400).json({ ok: false, error: "bad id" });
    try { const out = await fn(req); res.json({ ok: true, result: out }); setTimeout(() => refresh(true), 400); }
    catch (e) { res.status(e.status || 500).json({ ok: false, error: e.message, details: e.data }); }
  };

  async function executeTask(action, rawId) {
    if (!memory.state) await refresh(false);
    const live = pool ? memory.state : materializeDemo(demoStore, { authRequired: Boolean(DASHBOARD_PASSWORD), dailyBudgetUsd: DAILY_BUDGET_USD });
    const resolved = resolveTask(live, rawId);
    if (resolved.error) {
      const e = new Error(resolved.error);
      e.status = resolved.status || 400;
      throw e;
    }
    const run = resolved.run;
    if (action === "stop") {
      if (!ACTIVE.has(run.status)) {
        const e = new Error("no active run to stop");
        e.status = 409;
        throw e;
      }
      if (!pool) return applyDemoControl(demoStore, { route: "/api/control/runs/" + run.id + "/stop", id: run.id, body: {} });
      if (!uuid(run.id)) { const e = new Error("bad id"); e.status = 400; throw e; }
      return pc("POST", "/heartbeat-runs/" + run.id + "/cancel", {});
    }
    if (action === "retry") {
      if (!run.agentId) { const e = new Error("run has no agent"); e.status = 404; throw e; }
      if (!pool) return applyDemoControl(demoStore, { route: "/api/control/runs/" + run.id + "/retry", id: run.id, body: {} });
      if (!uuid(run.agentId)) { const e = new Error("bad agent id"); e.status = 400; throw e; }
      return pc("POST", "/agents/" + run.agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: retry" });
    }
    const e = new Error("unknown action");
    e.status = 400;
    throw e;
  }

  function taskRoute(action) {
    return async (req, res) => {
      try {
        const out = await executeTask(action, req.params.id);
        res.json({ ok: true, result: out });
        setTimeout(() => refresh(true), pool ? 400 : 40);
      } catch (e) {
        res.status(e.status || 500).json({ ok: false, error: e.message });
      }
    };
  }

  async function executeExternal(action, arg) {
    if (!memory.state) await refresh(false);
    if (action === "new") {
      const title = String((arg && typeof arg === "object" ? arg.title : arg) || "").trim();
      if (!title) { const e = new Error("title required"); e.status = 400; throw e; }
      if (!pool) {
        const description = arg && typeof arg === "object" ? String(arg.description || "") : "";
        const assigneeAgentId = arg && typeof arg === "object" && arg.assigneeAgentId ? String(arg.assigneeAgentId) : null;
        const issue = createDemoIssue(demoStore, { title, description, priority: "medium", status: "todo", assigneeAgentId });
        setTimeout(() => refresh(true), 40);
        return { summary: (issue.identifier || issue.id) + " " + title, issue };
      }
      const companyId = memory.state?.company?.id;
      if (!companyId || !uuid(companyId)) { const e = new Error("company unknown"); e.status = 503; throw e; }
      const description = arg && typeof arg === "object" ? String(arg.description || "").slice(0, 8000) : "";
      const body = { title, description, priority: "medium", status: "todo" };
      const assigneeAgentId = arg && typeof arg === "object" ? optId(arg.assigneeAgentId, "assigneeAgentId") : null;
      if (assigneeAgentId) body.assigneeAgentId = assigneeAgentId;
      const created = await pc("POST", "/companies/" + companyId + "/issues", body);
      setTimeout(() => refresh(true), 400);
      return { summary: (created.identifier || created.id || "issue") + " " + title, issue: created };
    }
    if (action === "approve") {
      if (!pool) {
        applyDemoControl(demoStore, { route: "/api/control/approvals/" + arg + "/approve", id: String(arg), body: {} });
        setTimeout(() => refresh(true), 40);
        return { summary: "approved " + arg };
      }
      if (!uuid(arg)) { const e = new Error("bad id"); e.status = 400; throw e; }
      await pc("POST", "/approvals/" + arg + "/approve", { decisionNote: "Approved from Telegram" });
      setTimeout(() => refresh(true), 400);
      return { summary: "approved " + arg };
    }
    if (action === "reject") {
      if (!pool) {
        applyDemoControl(demoStore, { route: "/api/control/approvals/" + arg + "/reject", id: String(arg), body: {} });
        setTimeout(() => refresh(true), 40);
        return { summary: "rejected " + arg };
      }
      if (!uuid(arg)) { const e = new Error("bad id"); e.status = 400; throw e; }
      await pc("POST", "/approvals/" + arg + "/reject", { decisionNote: "Rejected from Telegram" });
      setTimeout(() => refresh(true), 400);
      return { summary: "rejected " + arg };
    }
    if (action === "wake" || action === "agent-stop" || action === "agent-retry") {
      if (!memory.state) await refresh(false);
      const live = pool ? memory.state : materializeDemo(demoStore, { authRequired: Boolean(DASHBOARD_PASSWORD), dailyBudgetUsd: DAILY_BUDGET_USD });
      const agent = (live?.agents || []).find((a) => a.id === arg);
      if (!agent) { const e = new Error("agent not found"); e.status = 404; throw e; }
      if (action === "agent-stop") {
        if (!agent.activeRunId) { const e = new Error(agent.name + " has no active run"); e.status = 409; throw e; }
        if (!pool) applyDemoControl(demoStore, { route: "/api/control/runs/" + agent.activeRunId + "/stop", id: agent.activeRunId, body: {} });
        else await pc("POST", "/heartbeat-runs/" + agent.activeRunId + "/cancel", {});
        setTimeout(() => refresh(true), pool ? 400 : 40);
        return { summary: "stopped " + agent.name, agentId: agent.id };
      }
      if (!pool) applyDemoControl(demoStore, { route: "/api/control/agents/" + agent.id + "/wake", id: agent.id, body: {} });
      else {
        if (!uuid(agent.id)) { const e = new Error("bad agent id"); e.status = 400; throw e; }
        await pc("POST", "/agents/" + agent.id + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: Telegram " + action });
      }
      setTimeout(() => refresh(true), pool ? 400 : 40);
      return { summary: (action === "wake" ? "woke " : "retried ") + agent.name, agentId: agent.id };
    }
    if (action === "steer") {
      const issueId = String(arg?.issueId || "").trim();
      const body = String(arg?.body || "").trim();
      const agentId = arg?.agentId ? String(arg.agentId).trim() : null;
      if (!issueId) { const e = new Error("issueId required"); e.status = 400; throw e; }
      if (!body) { const e = new Error("Empty steer message"); e.status = 400; throw e; }
      if (!pool) {
        applyDemoControl(demoStore, { route: "/api/control/issues/" + issueId + "/steer", id: issueId, body: { body, agentId } });
        setTimeout(() => refresh(true), 40);
        return { summary: "steered " + issueId, issueId, agentId };
      }
      if (!uuid(issueId)) { const e = new Error("bad issue id"); e.status = 400; throw e; }
      await pc("POST", "/issues/" + issueId + "/comments", { body });
      if (agentId && uuid(agentId)) {
        try { await pc("POST", "/agents/" + agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: Telegram steer" }); } catch {}
      }
      setTimeout(() => refresh(true), 400);
      return { summary: "steered " + issueId, issueId, agentId };
    }
    const out = await executeTask(action, arg);
    setTimeout(() => refresh(true), pool ? 400 : 40);
    return { summary: (out?.issueIdentifier || out?.runId || out?.agentId || action) + " " + (out?.status || "ok") };
  }

  function mount(app) {
    app.post("/api/control/agents/:id/wake", ctl((req) => pc("POST", "/agents/" + req.params.id + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: wake" })));
    app.post("/api/control/agents/:id/pause", ctl((req) => pc("POST", "/agents/" + req.params.id + "/pause", {})));
    app.post("/api/control/agents/:id/resume", ctl((req) => pc("POST", "/agents/" + req.params.id + "/resume", {})));
    app.post("/api/control/agents/:id/heartbeat", ctl((req) => pc("POST", "/agents/" + req.params.id + "/heartbeat/invoke", {})));
    app.post("/api/control/runs/:id/stop", ctl((req) => pc("POST", "/heartbeat-runs/" + req.params.id + "/cancel", {})));
    app.post("/api/control/runs/:id/retry", ctl(async (req) => {
      const run = (memory.state?.runs || []).find((r) => r.id === req.params.id);
      if (!run?.agentId) { const e = new Error("run not found"); e.status = 404; throw e; }
      if (!uuid(run.agentId)) { const e = new Error("bad agent id"); e.status = 400; throw e; }
      return pc("POST", "/agents/" + run.agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: retry run" });
    }));
    app.post("/api/control/approvals/:id/approve", ctl((req) => pc("POST", "/approvals/" + req.params.id + "/approve", { decisionNote: req.body?.decisionNote || req.body?.note || "Approved from Swarm dashboard" })));
    app.post("/api/control/approvals/:id/reject", ctl((req) => pc("POST", "/approvals/" + req.params.id + "/reject", { decisionNote: req.body?.decisionNote || req.body?.note || "Rejected from Swarm dashboard" })));
    app.post("/api/control/issues", async (req, res) => {
      try {
        const title = String(req.body?.title || "").trim();
        if (!title) return res.status(400).json({ ok: false, error: "title required" });
        if (title.length > 300) return res.status(400).json({ ok: false, error: "title too long" });
        const description = req.body?.description == null ? "" : String(req.body.description).slice(0, 8000);
        const priority = req.body?.priority || "medium";
        const status = req.body?.status || "todo";
        const prios = ["low", "medium", "high", "critical", "urgent"];
        const statuses = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"];
        if (!prios.includes(priority)) return res.status(400).json({ ok: false, error: "bad priority" });
        if (!statuses.includes(status)) return res.status(400).json({ ok: false, error: "bad status" });
        const wake = Boolean(req.body?.wake);
        if (!pool) {
          const issue = createDemoIssue(demoStore, {
            title, description, priority, status, wake,
            projectId: optId(req.body?.projectId, "projectId", { demo: true }),
            assigneeAgentId: optId(req.body?.assigneeAgentId, "assigneeAgentId", { demo: true }),
          });
          res.json({ ok: true, result: issue });
          setTimeout(() => refresh(true), 40);
          return;
        }
        const projectId = optId(req.body?.projectId, "projectId");
        const assigneeAgentId = optId(req.body?.assigneeAgentId, "assigneeAgentId");
        const companyId = memory.state?.company?.id;
        if (!companyId || !uuid(companyId)) return res.status(503).json({ ok: false, error: "company unknown" });
        const body = { title, description, priority, status };
        if (projectId) body.projectId = projectId;
        if (assigneeAgentId) body.assigneeAgentId = assigneeAgentId;
        const created = await pc("POST", "/companies/" + companyId + "/issues", body);
        if (wake && assigneeAgentId) {
          try { await pc("POST", "/agents/" + assigneeAgentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: new task" }); } catch {}
        }
        res.json({ ok: true, result: created });
        setTimeout(() => refresh(true), 400);
      } catch (e) {
        res.status(e.status || 500).json({ ok: false, error: e.message, details: e.data });
      }
    });
    app.post("/api/control/issues/:id/approve", ctl(async (req) => {
      const note = req.body?.note || "Approved from Swarm dashboard";
      await pc("POST", "/issues/" + req.params.id + "/comments", { body: "✅ " + note });
      return pc("PATCH", "/issues/" + req.params.id, { status: "done" });
    }));
    app.post("/api/tasks/:id/stop", taskRoute("stop"));
    app.post("/api/tasks/:id/retry", taskRoute("retry"));
    app.post("/api/control/issues/:id/steer", ctl(async (req) => {
      const body = String(req.body?.body || "").trim();
      if (!body) { const e = new Error("Empty steer message"); e.status = 400; throw e; }
      const out = await pc("POST", "/issues/" + req.params.id + "/comments", { body });
      const agentId = req.body?.agentId;
      if (agentId && uuid(agentId)) { try { await pc("POST", "/agents/" + agentId + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason: "Swarm dashboard: steer" }); } catch {} }
      return out;
    }));
  }

  return { mount, executeTask, executeExternal };
}

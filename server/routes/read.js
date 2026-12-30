// Snapshot, run logs, and issue comments.
import { fetchLogs, uuid, iso, q } from "../adapters/paperclip.js";
import { demoLogs, demoComments } from "../adapters/demo.js";
import { getActiveAdapter } from "../adapters/registry.js";
import { findIssue } from "../store/slim-state.js";
import { serializedSnapshot } from "../store/snapshot-json.js";

export function mountRead(app, { memory, demoStore, runtime }) {
  app.get("/api/state", async (req, res) => {
    if (!memory.state) await runtime.refresh(false);
    // ?slim=1 drops issue descriptions and run results/tails (dashboard UI).
    const slim = req.query?.slim === "1" || req.query?.slim === "true";
    const sendSnapshot = () => {
      const { json, etag } = serializedSnapshot(memory, memory.state, slim);
      if (etag) res.setHeader("ETag", etag);
      if (etag && req.get("X-Swarm-State") === etag) {
        res.status(304).end();
        return;
      }
      res.type("application/json");
      res.send(json);
    };
    if (res.stampSnapshot) res.stampSnapshot(sendSnapshot);
    else sendSnapshot();
  });

  // One issue with its full description, loaded on demand by the Inspector.
  app.get("/api/issues/:id", async (req, res) => {
    if (!memory.state) await runtime.refresh(false);
    const issue = findIssue(memory.state, req.params.id);
    if (!issue) return res.status(404).json({ error: "issue not found" });
    res.json(issue);
  });

  app.get("/api/logs", async (req, res) => {
    try {
      let ids = String(req.query.runs || "").split(",").filter(Boolean);
      if (!ids.length && req.query.agent) ids = (memory.state?.runs || []).filter((r) => r.agentId === req.query.agent).slice(0, 5).map((r) => r.id);
      if (!ids.length) ids = runtime.watchedRunIds();
      ids = ids.slice(0, 12);
      const adapter = getActiveAdapter();
      if (adapter.id === "local") {
        const logs = [];
        for (const id of ids) logs.push(...await adapter.getRunLog(id, {}));
        logs.sort((a, b) => new Date(a.at) - new Date(b.at) || a.seq - b.seq);
        for (const id of ids) {
          const seqs = logs.filter((l) => l.runId === id);
          if (memory.logCursors.get(id) == null) memory.logCursors.set(id, seqs.reduce((m, l) => Math.max(m, l.seq), -1));
        }
        return res.json({ runs: ids, logs: logs.slice(-800) });
      }
      if (adapter.id !== "paperclip") {
        const logs = demoLogs(demoStore, ids);
        for (const id of ids) {
          const seqs = logs.filter((l) => l.runId === id);
          if (memory.logCursors.get(id) == null) memory.logCursors.set(id, seqs.reduce((m, l) => Math.max(m, l.seq), -1));
        }
        return res.json({ runs: ids, logs: logs.slice(-800) });
      }
      ids = ids.filter((id) => uuid(id));
      const logs = await fetchLogs(ids);
      for (const id of ids) if (memory.logCursors.get(id) == null) memory.logCursors.set(id, logs.filter((l) => l.runId === id).reduce((m, l) => Math.max(m, l.seq), -1));
      res.json({ runs: ids, logs: logs.slice(-800) });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });

  app.get("/api/issues/:id/comments", async (req, res) => {
    try {
      const adapter = getActiveAdapter();
      if (adapter.id === "local") return res.json(adapter.getComments(req.params.id));
      if (adapter.id !== "paperclip") return res.json(demoComments(demoStore, req.params.id));
      const rows = await q("select c.id, c.body, c.author_type, c.author_agent_id, c.created_at, a.name as agent_name from issue_comments c left join agents a on a.id=c.author_agent_id where c.issue_id=$1 and c.deleted_at is null order by c.created_at asc limit 100", [req.params.id]);
      res.json(rows.map((c) => ({ id: c.id, body: c.body, authorType: c.author_type, author: c.agent_name || (c.author_type === "user" ? "Board" : c.author_type), createdAt: iso(c.created_at) })));
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
}

import React, { useMemo } from "react";
import { ArrowRight, Clock, GitBranch, Layers } from "lucide-react";
import { statusColor } from "../App.jsx";
import { Badge } from "../ui/index.js";

function initials(name) {
  const parts = String(name || "?").trim().split(/[\s_-]+/).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function classifyArea(item, missionProjects) {
  if (missionProjects.length > 1) {
    const text = ((item.title || "") + " " + (item.branch || "") + " " + (item.repoPath || "")).toLowerCase();
    for (const p of missionProjects) {
      if (text.includes(p.name.toLowerCase()) || text.includes(p.id.toLowerCase())) return p.name;
    }
    return missionProjects[0].name;
  }
  const role = String(item.role || "").toLowerCase();
  const title = String(item.title || "").toLowerCase();
  if (role === "reviewer" || role === "qa" || /review|qa|gate|test|verify/.test(title)) return "Review / Integration";
  if (/frontend|ui|web|css|nav|view|panel|modal/.test(title) || role === "frontend") return "Frontend / Web";
  if (/backend|server|api|route|store|db|node|worker/.test(title) || role === "backend") return "Backend / Server";
  if (role === "supervisor" || role === "architect" || role === "planner") return "Planning";
  return "Implementation";
}

function statusTone(st) {
  if (st === "running" || st === "in_progress") return "running";
  if (st === "done" || st === "succeeded" || st === "completed") return "idle";
  if (st === "blocked") return "blocked";
  if (st === "failed" || st === "error") return "error";
  if (st === "waiting" || st === "queued" || st === "waiting_human") return "stuck";
  return "paused";
}

export default function WorkGrid({
  mission = null,
  missions = [],
  projects = [],
  state = null,
  onSelectWorker = null,
  onSelectAgent = null,
  compact = false,
}) {
  const { rows, columns, cells, waitingOn } = useMemo(() => {
    const projMap = new Map((projects || []).map((p) => [p.id, p]));
    const missionList = mission ? [mission] : (missions || []).slice(0, 6);
    const missionProjects = mission
      ? (mission.projects?.length ? mission.projects : (mission.projectIds || []).map((id) => projMap.get(id)).filter(Boolean))
      : projects;

    const agentMap = new Map();
    const colSet = new Set();
    const cellMap = new Map();
    const waiting = [];

    // Collect from mission workers + supervisor
    for (const m of missionList) {
      if (m.supervisorAgentName) {
        const key = m.supervisorAgentId || m.supervisorAgentName;
        if (!agentMap.has(key)) {
          agentMap.set(key, {
            id: key,
            name: m.supervisorAgentName,
            role: "supervisor",
            status: m.supervisorBusy ? "running" : (m.status === "running" ? "active" : "idle"),
          });
        }
        if (mission && (m.status === "running" || m.status === "waiting_human")) {
          const col = missionProjects.length > 1 ? missionProjects[0].name : "Planning";
          colSet.add(col);
          cellMap.set(key + "::" + col, {
            title: m.status === "waiting_human" ? "Waiting for human approval" : ("Cycle " + (m.cycle || 1) + " · orchestrating"),
            status: m.supervisorBusy ? "running" : (m.status === "waiting_human" ? "waiting" : "active"),
            sub: "supervisor · " + (m.autonomyPolicy || "full_auto"),
            worker: null,
          });
        }
      }

      for (const w of m.workers || []) {
        const key = w.agentId || w.agentName || w.role || w.id;
        if (!agentMap.has(key)) {
          agentMap.set(key, {
            id: key,
            name: w.agentName || w.role || "Worker",
            role: w.role || "worker",
            status: w.status || "idle",
          });
        } else if (w.status === "running") {
          agentMap.get(key).status = "running";
        }
        const col = mission
          ? classifyArea(w, missionProjects)
          : ((m.projects?.[0]?.name) || classifyArea(w, []));
        colSet.add(col);
        const ck = key + "::" + col;
        const prev = cellMap.get(ck);
        // Prefer running/active over older completed workers in same cell
        if (!prev || w.status === "running" || (prev.status !== "running" && w.iteration >= (prev.worker?.iteration || 0))) {
          cellMap.set(ck, {
            title: w.title || w.role || "Worker task",
            status: w.status || "queued",
            sub: w.branch || (w.targetNode && w.targetNode !== "auto" ? w.targetNode : w.role),
            worker: w,
            missionId: m.id,
          });
        }
        if (w.status === "queued" || w.status === "waiting") {
          waiting.push({
            who: w.agentName || w.role || "Worker",
            what: w.title || "Queued task",
            on: m.supervisorAgentName || "Supervisor",
            status: w.status,
          });
        }
      }

      if (m.status === "waiting_human" && m.escalation?.question) {
        waiting.push({
          who: m.supervisorAgentName || "Supervisor",
          what: m.escalation.question.slice(0, 80),
          on: "Human approval",
          status: "waiting",
        });
      }
      if (m.requireIntegrationGate && m.integrationGate?.status === "idle" && m.status === "running") {
        waiting.push({
          who: m.supervisorAgentName || "Supervisor",
          what: "Integration gate",
          on: "Active workers",
          status: "waiting",
        });
      }
    }

    // Also include blocked issues from state.relations when available
    if (state?.relations?.length && state?.issues?.length) {
      const issueById = new Map(state.issues.map((i) => [i.id, i]));
      const agentById = new Map((state.agents || []).map((a) => [a.id, a]));
      for (const rel of state.relations.slice(0, 8)) {
        if (rel.type !== "blocks" && rel.relationType !== "blocks") continue;
        const blocked = issueById.get(rel.relatedIssueId);
        const blocker = issueById.get(rel.issueId);
        if (!blocked || blocked.status === "done" || blocked.status === "cancelled") continue;
        const who = agentById.get(blocked.assigneeAgentId)?.name || blocked.identifier || "Task";
        const on = agentById.get(blocker?.assigneeAgentId)?.name || blocker?.identifier || "Dependency";
        waiting.push({ who, what: blocked.title || blocked.identifier, on, status: blocker?.status || "blocked" });
      }
    }

    // Fallback to state.agents + state.issues if no mission workers yet
    if (agentMap.size === 0 && state?.agents?.length) {
      for (const a of state.agents.slice(0, 6)) {
        agentMap.set(a.id, { id: a.id, name: a.name, role: a.role || "agent", status: a.status });
      }
      const openIssues = (state.issues || []).filter((i) => !["done", "cancelled"].includes(i.status)).slice(0, 12);
      for (const iss of openIssues) {
        if (!iss.assigneeAgentId || !agentMap.has(iss.assigneeAgentId)) continue;
        const col = classifyArea({ title: iss.title, role: "" }, missionProjects);
        colSet.add(col);
        cellMap.set(iss.assigneeAgentId + "::" + col, {
          title: iss.title,
          status: iss.status,
          sub: iss.identifier || "",
          worker: null,
        });
      }
    }

    const cols = [...colSet];
    if (!cols.length && agentMap.size > 0) cols.push("Active Work");
    return {
      rows: [...agentMap.values()],
      columns: cols.slice(0, 4),
      cells: cellMap,
      waitingOn: waiting.slice(0, 6),
    };
  }, [mission, missions, projects, state]);

  if (!rows.length) {
    return (
      <div className="glass p-3 text-xs text-white/45 flex items-center gap-2">
        <Layers size={14} strokeWidth={1.75} className="shrink-0 text-white/35" />
        <span>No active agent work yet. Start a mission or assign a task to populate the Work grid.</span>
      </div>
    );
  }

  return (
    <div className={"work-grid-wrap " + (compact ? "work-grid-compact" : "")} data-work-grid="1">
      <div className="glass p-3 min-w-0 overflow-x-auto scroll-thin">
        <div className="flex items-center justify-between gap-2 mb-2.5">
          <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 flex items-center gap-1.5">
            <Layers size={12} strokeWidth={1.75} /> Work · Agents × {mission ? "Areas" : "Projects"}
          </div>
          <span className="mono text-[10px] text-white/35">{rows.length} agents · {columns.length} cols</span>
        </div>
        <table className="work-grid-table">
          <thead>
            <tr>
              <th className="work-grid-agent-col">Agent</th>
              {columns.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((agent) => (
              <tr key={agent.id}>
                <td>
                  <button
                    type="button"
                    className="work-grid-agent"
                    onClick={() => onSelectAgent?.(agent.id)}
                    disabled={!onSelectAgent}
                  >
                    <span className="work-grid-avatar mono">{initials(agent.name)}</span>
                    <span className="min-w-0 text-left">
                      <span className="block text-xs font-semibold text-white/90 truncate">{agent.name}</span>
                      <span className="block mono text-[10px] text-white/45 truncate flex items-center gap-1">
                        <span className="inline-block w-1.5 h-1.5 rounded-full shrink-0" style={{ background: statusColor(agent.status) }} />
                        {agent.role}
                      </span>
                    </span>
                  </button>
                </td>
                {columns.map((col) => {
                  const cell = cells.get(agent.id + "::" + col);
                  if (!cell) {
                    return <td key={col}><div className="work-grid-empty">—</div></td>;
                  }
                  const clickable = Boolean(cell.worker && onSelectWorker);
                  return (
                    <td key={col}>
                      <div
                        role={clickable ? "button" : undefined}
                        tabIndex={clickable ? 0 : undefined}
                        onClick={clickable ? () => onSelectWorker(cell.worker) : undefined}
                        onKeyDown={clickable ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelectWorker(cell.worker); } } : undefined}
                        className={"work-grid-cell" + (cell.status === "running" ? " is-running" : "") + (clickable ? " is-clickable" : "")}
                      >
                        <div className="flex items-start justify-between gap-1.5 min-w-0">
                          <span className="text-xs text-white/90 font-medium line-clamp-2 leading-snug">{cell.title}</span>
                          <Badge variant={statusTone(cell.status)} className="shrink-0">{cell.status}</Badge>
                        </div>
                        {cell.sub && (
                          <div className="mono text-[10px] text-white/45 truncate mt-1 flex items-center gap-1">
                            {cell.worker?.branch && <GitBranch size={10} strokeWidth={1.75} className="shrink-0" />}
                            <span className="truncate">{cell.sub}</span>
                          </div>
                        )}
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {waitingOn.length > 0 && (
        <div className="glass p-3 min-w-0">
          <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 flex items-center gap-1.5 mb-2">
            <Clock size={12} strokeWidth={1.75} /> Waiting on ({waitingOn.length})
          </div>
          <div className="space-y-1.5">
            {waitingOn.map((item, idx) => (
              <div key={idx} className="work-wait-row">
                <span className="text-xs text-white/85 truncate">
                  <strong className="font-semibold">{item.who}</strong> · {item.what}
                </span>
                <span className="mono text-[10px] text-white/45 inline-flex items-center gap-1 shrink-0">
                  <ArrowRight size={10} strokeWidth={1.75} /> {item.on}
                  <Badge variant={statusTone(item.status)}>{item.status}</Badge>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

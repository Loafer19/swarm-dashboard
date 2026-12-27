import React, { useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { ArrowLeft } from "lucide-react";
import { statusColor, fmtDur, ago } from "../App.jsx";
import { Btn, useAction, StatusPill, StuckBadge, FailedBadge } from "./CardsView.jsx";

const COLS = [
  { key: "backlog", label: "Backlog", match: ["backlog"] },
  { key: "todo", label: "Todo", match: ["todo"] },
  { key: "in_progress", label: "In progress", match: ["in_progress"] },
  { key: "in_review", label: "In review", match: ["in_review"] },
  { key: "blocked", label: "Blocked", match: ["blocked"] },
  { key: "done", label: "Done", match: ["done", "cancelled"] },
];

const CLOSED = ["done", "cancelled"];
const RUN_ACTIVE = ["running", "queued", "starting"];

// Adapter-agnostic dependency chains: "Agent A / Task X is waiting on Agent B / Task Y".
// Sources: blocked-by relations (issue blocks related), open subtasks of open parents,
// and explicit dependency-style relations (depends_on / blocked_by / waits_for).
export function buildDependencyChains(state) {
  const issues = state.issues || [];
  const byId = new Map(issues.map((i) => [i.id, i]));
  const agents = state.agents || [];
  const agentName = (id) => agents.find((a) => a.id === id)?.name || "Unassigned";
  const out = [];
  const seen = new Set();
  const push = (waiting, blocker, kind) => {
    if (!waiting || !blocker || waiting.id === blocker.id) return;
    if (CLOSED.includes(waiting.status)) return;
    const key = waiting.id + ">" + blocker.id;
    if (seen.has(key)) return;
    seen.add(key);
    const resolved = CLOSED.includes(blocker.status);
    const blockerRun = (state.runs || []).find((r) => r.issueId === blocker.id && RUN_ACTIVE.includes(r.status));
    out.push({
      id: kind + ":" + key,
      kind,
      waiting,
      blocker,
      waitingAgent: agentName(waiting.assigneeAgentId),
      blockerAgent: agentName(blocker.assigneeAgentId),
      resolved,
      blockerRunning: !!blockerRun,
    });
  };
  for (const r of state.relations || []) {
    const type = String(r.type || "").toLowerCase();
    if (type === "blocks") push(byId.get(r.relatedIssueId), byId.get(r.issueId), "blocked by");
    else if (/depend|blocked_by|waits|requires/.test(type)) push(byId.get(r.issueId), byId.get(r.relatedIssueId), "depends on");
  }
  for (const child of issues) {
    if (!child.parentId || CLOSED.includes(child.status)) continue;
    const parent = byId.get(child.parentId);
    if (!parent || CLOSED.includes(parent.status)) continue;
    push(parent, child, "subtask");
  }
  // Unresolved first, then blocked tasks, then the rest.
  return out.sort((a, b) => (a.resolved - b.resolved) || ((b.waiting.status === "blocked") - (a.waiting.status === "blocked")));
}

function IssueChip({ issue, agent, role, setSelected }) {
  return (
    <button type="button" onClick={() => setSelected({ kind: "issue", id: issue.id })} title={issue.identifier + " " + issue.title} className="min-w-0 flex-1 text-left rounded-md border border-white/5 bg-white/[0.02] hover:border-accent/50 px-2.5 py-2">
      <div className="mono text-[9px] uppercase tracking-wider text-white/35">{role}</div>
      <div className="text-xs text-white/85 truncate">{agent}</div>
      <div className="mono text-[10.5px] truncate"><span className="text-accent/90">{issue.identifier}</span> <span className="text-white/60">{issue.title}</span></div>
      <div className="mt-1"><span className="mono text-[9.5px] px-1.5 py-0.5 rounded border" style={{ color: statusColor(issue.status), borderColor: statusColor(issue.status) + "66" }}>{issue.status}</span></div>
    </button>
  );
}

function HandoffsView({ chains, setSelected, state }) {
  const open = chains.filter((c) => !c.resolved);
  const handoffs = (state.handoffs || []).slice(0, 12);
  const agentName = (id) => state.agents.find((a) => a.id === id)?.name || "—";
  return (
    <div className="flex-1 min-h-0 overflow-y-auto scroll-thin space-y-3">
      <div className="handoff-chain">
        {chains.map((c) => (
          <div key={c.id} className={"rounded-md border px-2 py-2 flex flex-col sm:flex-row items-stretch sm:items-center gap-2 " + (c.resolved ? "border-white/5 opacity-70" : "border-white/10 bg-black/20")}>
            <IssueChip issue={c.waiting} agent={c.waitingAgent} role={c.kind === "subtask" ? "parent waits" : "waiting"} setSelected={setSelected} />
            <div className="shrink-0 flex sm:flex-col items-center gap-1 px-1 mono text-[9.5px] text-white/45">
              <span className="inline-flex items-center gap-1 whitespace-nowrap"><ArrowRight size={14} strokeWidth={1.75} className="sm:hidden rotate-90" /><span className="hidden sm:inline">{c.kind}</span><ArrowRight size={14} strokeWidth={1.75} className="hidden sm:block" /></span>
              <span className="sm:hidden">{c.kind}</span>
              <span className={"px-1.5 rounded border " + (c.resolved ? "border-emerald-400/40 text-emerald-300" : c.blockerRunning ? "border-accent/50 text-orange-300" : "border-amber-300/40 text-amber-200")}>{c.resolved ? "unblocked" : c.blockerRunning ? "in progress" : "waiting"}</span>
            </div>
            <IssueChip issue={c.blocker} agent={c.blockerAgent} role={c.kind === "subtask" ? "open subtask" : "waiting on"} setSelected={setSelected} />
          </div>
        ))}
        {chains.length === 0 && <div className="mono text-[11px] text-white/35 py-6 text-center">No active dependency chains. Tasks are not waiting on each other.</div>}
      </div>
      {handoffs.length > 0 && (
        <div>
          <div className="mono text-[10px] uppercase tracking-[0.25em] text-white/45 mb-1.5">Recent agent handoffs</div>
          <div className="space-y-1">
            {handoffs.map((h) => {
              const issue = h.issueId ? state.issues.find((i) => i.id === h.issueId) : null;
              return (
                <button key={h.id} type="button" disabled={!issue} onClick={() => issue && setSelected({ kind: "issue", id: issue.id })} className="w-full text-left mono text-[10.5px] text-white/60 hover:text-white flex items-center gap-1.5 min-w-0 px-1 py-0.5">
                  <span className="truncate">{agentName(h.fromAgentId)}</span><ArrowRight size={12} strokeWidth={1.75} className="shrink-0" /><span className="truncate">{agentName(h.toAgentId)}</span>
                  <span className="text-white/30 shrink-0">{h.kind}</span>
                  {issue && <span className="text-accent/80 shrink-0">{issue.identifier}</span>}
                  <span className="text-white/25 ml-auto shrink-0">{ago(h.at)}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div className="mono text-[10px] text-white/30">{open.length} open · {chains.length - open.length} resolved dependencies</div>
    </div>
  );
}

export default function MatrixView({ state, setSelected }) {
  const { busy, msg, run } = useAction();
  const [tab, setTab] = useState(() => { try { return localStorage.getItem("swarm.matrixTab") === "handoffs" ? "handoffs" : "board"; } catch { return "board"; } });
  const pickTab = (t) => { setTab(t); try { localStorage.setItem("swarm.matrixTab", t); } catch {} };
  const chains = useMemo(() => buildDependencyChains(state), [state]);
  const openChains = chains.filter((c) => !c.resolved).length;

  const cols = COLS.map((c) => ({ ...c, items: state.issues.filter((i) => c.match.includes(i.status)) }));
  const other = state.issues.filter((i) => !COLS.some((c) => c.match.includes(i.status)));
  if (other.length) cols.push({ key: "other", label: "Other", match: [], items: other });

  const blockers = useMemo(() => {
    const m = new Map();
    for (const r of state.relations) {
      if (r.type !== "blocks") continue;
      // issue_relations: issue_id blocks related_issue_id (Paperclip "blocks")
      if (!m.has(r.relatedIssueId)) m.set(r.relatedIssueId, []);
      m.get(r.relatedIssueId).push(r.issueId);
    }
    for (const i of state.issues) if (i.parentId) { if (!m.has(i.id)) m.set(i.id, []); }
    return m;
  }, [state]);

  const activeRuns = state.runs.filter((r) => ["running", "queued", "starting"].includes(r.status));
  const approvals = state.approvals || [];
  const gates = state.attention?.playbookGates || [];
  const agentName = (id) => state.agents.find((a) => a.id === id)?.name || "—";
  const openConsole = (sel) => setSelected({ ...sel, tab: "console" });

  return (
    <div className="h-full min-w-0 overflow-hidden grid grid-rows-[minmax(0,1.05fr)_minmax(0,1fr)] gap-3 p-3 lg:p-4">
      <section className="glass p-3 flex flex-col min-h-0 min-w-0 overflow-hidden">
        <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
          <div className="flex items-center gap-2 min-w-0">
            <div className="glass p-0.5 flex" role="tablist" aria-label="Matrix view">
              <button type="button" role="tab" aria-selected={tab === "board"} onClick={() => pickTab("board")} className={"mono text-[10px] uppercase tracking-wider h-6 px-2 rounded-[4px] " + (tab === "board" ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>Board</button>
              <button type="button" role="tab" aria-selected={tab === "handoffs"} onClick={() => pickTab("handoffs")} className={"mono text-[10px] uppercase tracking-wider h-6 px-2 rounded-[4px] " + (tab === "handoffs" ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>Handoffs{openChains ? " · " + openChains : ""}</button>
            </div>
            <div className="mono text-[10px] uppercase tracking-[0.25em] text-white/45 hidden md:block">{tab === "board" ? "Task pipeline" : "Handoffs / Dependencies"}</div>
          </div>
          <div className="mono text-[10px] text-white/35">{state.issues.length} issues · {chains.length} dependencies</div>
        </div>
        {tab === "handoffs" ? <HandoffsView chains={chains} setSelected={setSelected} state={state} /> : (
        <div className="flex-1 min-h-0 overflow-auto scroll-thin">
          <div className="grid gap-2 h-full" style={{ gridTemplateColumns: "repeat(" + cols.length + ", minmax(170px, 1fr))" }}>
            {cols.map((c) => (
              <div key={c.key} className="bg-black/25 rounded-md p-2 flex flex-col min-h-0">
                <div className="flex items-center justify-between mono text-[10px] uppercase tracking-wider mb-2 px-1">
                  <span style={{ color: statusColor(c.key) }}>{c.label}</span><span className="text-white/35">{c.items.length}</span>
                </div>
                <div className="space-y-1.5 overflow-y-auto scroll-thin">
                  {c.items.map((i) => {
                    const blockedBy = (blockers.get(i.id) || []).map((bid) => state.issues.find((x) => x.id === bid)?.identifier).filter(Boolean);
                    const children = state.issues.filter((x) => x.parentId === i.id).length;
                    const running = state.runs.some((r) => r.issueId === i.id && ["running", "queued", "starting"].includes(r.status));
                    const stuckRun = state.runs.find((r) => r.issueId === i.id && r.stuck);
                    return (
                      <button key={i.id} type="button" title={i.title} onClick={() => setSelected({ kind: "issue", id: i.id })} className={"w-full text-left rounded-md border px-2 py-1.5 bg-white/[0.02] hover:border-accent/50 " + (stuckRun ? "border-amber-400/60" : running ? "border-accent/50 glow-running" : "border-white/5")}>
                        <div className="flex justify-between items-center gap-1 mono text-[10px]"><span className="text-accent/90">{i.identifier}</span><span className="flex items-center gap-1">{stuckRun && <StuckBadge minutes={stuckRun.stuckMinutes} />}<span className="text-white/35">{i.priority}</span></span></div>
                        <div className="text-[11.5px] leading-snug line-clamp-2 text-white/85">{i.title}</div>
                        <div className="mono text-[9.5px] text-white/35 truncate mt-0.5 flex items-center gap-1">{agentName(i.assigneeAgentId)}{children ? " · " + children + " sub" : ""}{blockedBy.length ? <><ArrowLeft size={14} strokeWidth={1.75} />{blockedBy.join(",")}</> : ""}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
        )}
      </section>

      <section className="grid lg:grid-cols-[260px_minmax(0,1fr)] gap-3 min-h-0 min-w-0">
        <div className="glass p-3 flex flex-col min-h-0">
          <div className="mono text-[10px] uppercase tracking-[0.25em] text-white/45 mb-2">Runs</div>
          <div className="flex-1 overflow-y-auto scroll-thin space-y-1">
            {state.runs.slice(0, 25).map((r) => (
              <div key={r.id} className="rounded-md border border-transparent hover:bg-white/5">
                <button type="button" title="Open in Live Console" onClick={() => openConsole({ kind: "run", id: r.id })} className="w-full text-left px-2 py-1.5">
                  <div className="flex items-center justify-between gap-1 mono text-[10.5px]"><span className="truncate">{agentName(r.agentId)}</span><span className="flex items-center gap-1">{r.stuck && <StuckBadge minutes={r.stuckMinutes} />}{!r.stuck && r.status === "failed" && <FailedBadge />}<span style={{ color: statusColor(r.status) }}>{r.status}</span></span></div>
                  <div className="mono text-[9.5px] text-white/35 truncate">{r.issueIdentifier || ""} · {fmtDur(r.startedAt || r.createdAt, r.finishedAt)} · {ago(r.createdAt)}</div>
                </button>
                {(["running", "queued", "starting"].includes(r.status) || r.stuck || r.status === "failed") && (
                  <div className="flex gap-1 px-2 pb-1.5">
                    {["running", "queued", "starting"].includes(r.status) && <Btn tone="danger" disabled={!!busy} onClick={() => run("stop", "/api/tasks/" + encodeURIComponent(r.id) + "/stop")}>{busy === "stop" ? "…" : "Stop"}</Btn>}
                    {(r.stuck || r.status === "failed") && <Btn tone="accent" disabled={!!busy} onClick={() => run("retry", "/api/tasks/" + encodeURIComponent(r.id) + "/retry")}>{busy === "retry" ? "…" : "Retry"}</Btn>}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
        <div className="glass p-3 flex flex-col min-h-0 gap-3 overflow-y-auto scroll-thin">
          <div className="flex items-center justify-between gap-2">
            <div className="mono text-[10px] uppercase tracking-[0.25em] text-white/45">Active runs · live console</div>
            <div className="mono text-[10px] text-white/35">{activeRuns.length} active</div>
          </div>
          <div className="space-y-1.5">
            {activeRuns.map((r) => (
              <div key={r.id} className="bg-black/25 rounded-md px-2.5 py-2 flex flex-wrap items-center gap-2">
                <StatusPill status={r.status} />
                {r.stuck && <StuckBadge minutes={r.stuckMinutes} />}
                <span className="text-xs text-white/85 truncate">{agentName(r.agentId)}</span>
                <span className="mono text-[10px] text-accent/90">{r.issueIdentifier || ""}</span>
                <span className="mono text-[10px] text-white/35">{fmtDur(r.startedAt || r.createdAt, r.finishedAt)}</span>
                <span className="ml-auto flex items-center gap-1.5">
                  <Btn disabled={!!busy} onClick={() => openConsole({ kind: "run", id: r.id })}>Open Live Console <ArrowRight size={12} strokeWidth={1.75} /></Btn>
                  <Btn tone="danger" disabled={!!busy} title={"Stop " + agentName(r.agentId) + (r.issueIdentifier ? " · " + r.issueIdentifier : "")} onClick={() => run("stop", "/api/tasks/" + encodeURIComponent(r.id) + "/stop")}>{busy === "stop" ? "…" : "Stop"}</Btn>
                </span>
              </div>
            ))}
            {activeRuns.length === 0 && <div className="mono text-[11px] text-white/35">No active runs. Pick a run on the left to inspect it.</div>}
          </div>

          <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/5">
            <div className="mono text-[10px] uppercase tracking-[0.25em] text-white/45 pt-2">Approvals</div>
            <div className="mono text-[10px] text-white/35 pt-2">{approvals.length + gates.length} pending</div>
          </div>
          <div className="space-y-1.5">
            {approvals.map((a) => (
              <div key={a.id} className="bg-black/25 rounded-md px-2.5 py-2">
                <div className="text-xs text-white/85">{a.payload?.summary || a.payload?.title || a.type || "approval"}</div>
                <div className="mono text-[10px] text-white/35 mt-0.5">{a.type} · {agentName(a.agentId)} · {ago(a.createdAt)}</div>
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="accent" disabled={!!busy} onClick={() => run("approve", "/api/control/approvals/" + a.id + "/approve", { decisionNote: "Approved from Swarm dashboard" })}>Approve</Btn>
                  <Btn tone="danger" disabled={!!busy} onClick={() => run("reject", "/api/control/approvals/" + a.id + "/reject", { decisionNote: "Rejected from Swarm dashboard" })}>Reject</Btn>
                </div>
              </div>
            ))}
            {gates.map((g) => (
              <div key={g.id} className="bg-black/25 rounded-md px-2.5 py-2">
                <div className="text-xs text-white/85"><span className="mono text-accent/90">{g.playbookName}</span> · step {g.stepIndex + 1}/{g.stepCount} {g.stepLabel}</div>
                <div className="mono text-[10px] text-white/35 mt-0.5">playbook gate · waiting since {ago(g.since)}</div>
                <div className="flex gap-1.5 mt-2">
                  <Btn tone="accent" disabled={!!busy} onClick={() => run("approve", "/api/playbook-runs/" + encodeURIComponent(g.id) + "/approve")}>Approve</Btn>
                  <Btn tone="danger" disabled={!!busy} onClick={() => run("reject", "/api/playbook-runs/" + encodeURIComponent(g.id) + "/reject")}>Reject</Btn>
                </div>
              </div>
            ))}
            {approvals.length + gates.length === 0 && <div className="mono text-[11px] text-white/35">No pending approvals.</div>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {msg && <span className={"mono text-[10px] " + (msg.ok ? "text-green-300" : "text-red-300")}>{msg.text}</span>}
            {!state.controlEnabled && <span className="mono text-[10px] text-yellow-300/80">control API not configured</span>}
          </div>
        </div>
      </section>
    </div>
  );
}

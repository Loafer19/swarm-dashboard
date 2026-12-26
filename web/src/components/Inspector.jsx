import React, { useEffect, useState } from "react";
import { api, statusColor, fmtNum, fmtCost, fmtDur, ago, timeKyiv } from "../App.jsx";
import { StatusPill, Btn, useAction } from "../views/CardsView.jsx";
import LogTerminal from "./LogTerminal.jsx";

export default function Inspector({ state, logs, selected, setSelected, onClose, loadLogs }) {
  const { busy, msg, run } = useAction();
  const [steer, setSteer] = useState("");
  const [comments, setComments] = useState([]);
  const focusRun = selected.kind === "run" ? state.runs.find((r) => r.id === selected.id) : null;
  const agent = selected.kind === "agent" ? state.agents.find((a) => a.id === selected.id) : null;
  const issue = selected.kind === "issue" ? state.issues.find((i) => i.id === selected.id) : focusRun?.issueId ? state.issues.find((i) => i.id === focusRun.issueId) : null;

  const issueId = selected.kind === "run" ? null : (issue?.id || agent?.currentIssue?.id || null);
  useEffect(() => {
    if (!issueId) { setComments([]); return; }
    api("/api/issues/" + issueId + "/comments").then(setComments).catch(() => setComments([]));
  }, [issueId, state.generatedAt]);

  useEffect(() => {
    if (selected.kind === "run") loadLogs("?runs=" + encodeURIComponent(selected.id));
    else if (agent) loadLogs("?agent=" + agent.id);
  }, [selected.kind, selected.id, agent?.id]);

  const agentLogs = focusRun ? logs.filter((l) => l.runId === focusRun.id) : agent ? logs.filter((l) => l.agentId === agent.id) : logs.filter((l) => state.runs.find((r) => r.id === l.runId)?.issueId === issue?.id);
  const agentRuns = agent ? state.runs.filter((r) => r.agentId === agent.id) : state.runs.filter((r) => r.issueId === issue?.id);
  const agentIssues = agent ? state.issues.filter((i) => i.assigneeAgentId === agent.id).slice(0, 12) : [];
  const assignee = issue?.assigneeAgentId ? state.agents.find((a) => a.id === issue.assigneeAgentId) : null;

  const sendSteer = async () => {
    if (!issueId || !steer.trim()) return;
    await run("steer", "/api/control/issues/" + issueId + "/steer", { body: steer.trim(), agentId: agent?.id || assignee?.id });
    setSteer("");
    api("/api/issues/" + issueId + "/comments").then(setComments).catch(() => {});
  };

  return (
    <aside className="absolute top-0 right-0 h-full w-full sm:w-[440px] z-20 glass !rounded-none border-l border-white/10 flex flex-col shadow-2xl" style={{ background: "rgba(9,10,14,0.94)" }}>
      <div className="flex items-center justify-between px-4 py-3 border-b border-white/5">
        <div className="mono text-[10px] uppercase tracking-[0.25em] text-accent">{selected.kind} inspector</div>
        <button onClick={onClose} className="text-white/50 hover:text-white text-lg leading-none">×</button>
      </div>
      <div className="flex-1 overflow-y-auto scroll-thin p-4 space-y-4">
        {focusRun && (
          <>
            <div>
              <div className="mono text-accent text-xs">{focusRun.issueIdentifier || focusRun.id} · {focusRun.model || "run"}</div>
              <div className="text-lg font-semibold">{focusRun.issueTitle || "Run"}</div>
              <div className="flex items-center gap-2 mt-1 flex-wrap">
                <StatusPill status={focusRun.status} />
                <span className="mono text-[11px] text-white/45">{fmtDur(focusRun.startedAt || focusRun.createdAt, focusRun.finishedAt)} · {fmtNum((focusRun.inputTokens || 0) + (focusRun.outputTokens || 0))} tok · {fmtCost(focusRun.costCents)}</span>
              </div>
              {focusRun.error && <div className="text-red-300 text-xs mt-2">{focusRun.error}</div>}
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Btn tone="accent" disabled={busy} onClick={() => run("retry", "/api/control/runs/" + focusRun.id + "/retry")}>Retry</Btn>
              {["running", "queued"].includes(focusRun.status) && <Btn tone="danger" disabled={busy} onClick={() => run("stop", "/api/control/runs/" + focusRun.id + "/stop")}>Stop run</Btn>}
              {focusRun.agentId && <Btn disabled={busy} onClick={() => setSelected({ kind: "agent", id: focusRun.agentId })}>Agent</Btn>}
              {focusRun.issueId && <Btn disabled={busy} onClick={() => setSelected({ kind: "issue", id: focusRun.issueId })}>Issue</Btn>}
              {msg && <span className={"mono text-[10px] self-center " + (msg.ok ? "text-green-300" : "text-red-300")}>{msg.text}</span>}
            </div>
          </>
        )}
        {agent && (
          <>
            <div className="flex items-center justify-between">
              <div>
                <div className="text-lg font-semibold">{agent.name}</div>
                <div className="mono text-[11px] text-white/45">{agent.title || agent.role} · {agent.adapterType} · {agent.model || "default model"}</div>
              </div>
              <StatusPill status={agent.status} />
            </div>
            <div className="grid grid-cols-3 gap-2 mono text-[11px]">
              <div className="bg-black/30 rounded-md p-2"><div className="text-white/35 text-[9px] uppercase">Tokens</div>{fmtNum(agent.tokens.input + agent.tokens.output)}</div>
              <div className="bg-black/30 rounded-md p-2"><div className="text-white/35 text-[9px] uppercase">Cost</div>{fmtCost(agent.costCents)}</div>
              <div className="bg-black/30 rounded-md p-2"><div className="text-white/35 text-[9px] uppercase">Runtime</div>{agent.activeRunId ? fmtDur(agent.activeRunStartedAt) : "idle"}</div>
            </div>
            {agent.cwd && <div className="mono text-[10.5px] text-white/40 truncate">cwd: {agent.cwd}</div>}
            <div className="flex flex-wrap gap-1.5">
              <Btn tone="accent" disabled={busy} onClick={() => run("wake", "/api/control/agents/" + agent.id + "/wake")}>Wake</Btn>
              {agent.rawStatus === "paused"
                ? <Btn disabled={busy} onClick={() => run("resume", "/api/control/agents/" + agent.id + "/resume")}>Resume</Btn>
                : <Btn disabled={busy} onClick={() => run("pause", "/api/control/agents/" + agent.id + "/pause")}>Pause</Btn>}
              {agent.activeRunId && <Btn tone="danger" disabled={busy} onClick={() => run("stop", "/api/control/runs/" + agent.activeRunId + "/stop")}>Stop run</Btn>}
              {msg && <span className={"mono text-[10px] self-center " + (msg.ok ? "text-green-300" : "text-red-300")}>{msg.text}</span>}
            </div>
            <div>
              <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-1">Assigned issues</div>
              {agentIssues.map((i) => (
                <button key={i.id} onClick={() => setSelected({ kind: "issue", id: i.id })} className="w-full text-left flex items-center gap-2 py-1 text-xs hover:text-accent">
                  <span className="w-1.5 h-1.5 rounded-full" style={{ background: statusColor(i.status) }} />
                  <span className="mono text-white/50">{i.identifier}</span><span className="truncate">{i.title}</span>
                </button>
              ))}
              {agentIssues.length === 0 && <div className="text-xs text-white/30">none</div>}
            </div>
          </>
        )}
        {selected.kind === "issue" && issue && (
          <>
            <div>
              <div className="mono text-accent text-xs">{issue.identifier} · {issue.priority}</div>
              <div className="text-lg font-semibold">{issue.title}</div>
              {issue.description && <div className="text-sm text-white/65 mt-1 whitespace-pre-wrap">{issue.description}</div>}
              <div className="flex items-center gap-2 mt-1"><StatusPill status={issue.status} />{assignee && <button className="mono text-[11px] text-white/50 hover:text-accent" onClick={() => setSelected({ kind: "agent", id: assignee.id })}>→ {assignee.name}</button>}</div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {issue.status === "in_review" && <Btn tone="accent" disabled={busy} onClick={() => run("approve", "/api/control/issues/" + issue.id + "/approve")}>Approve → done</Btn>}
              {agentRuns.find((r) => ["running", "queued"].includes(r.status)) && <Btn tone="danger" disabled={busy} onClick={() => run("stop", "/api/control/runs/" + agentRuns.find((r) => ["running", "queued"].includes(r.status)).id + "/stop")}>Stop run</Btn>}
            </div>
          </>
        )}

        <div>
          <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-1">Runs</div>
          {agentRuns.slice(0, 8).map((r) => (
            <div key={r.id} className="mono text-[10.5px] flex justify-between gap-2 py-0.5 text-white/55">
              <span style={{ color: statusColor(r.status) }}>{r.status}</span>
              <span className="truncate flex-1">{r.issueIdentifier || ""} {r.issueTitle || ""}</span>
              <span>{fmtDur(r.startedAt || r.createdAt, r.finishedAt)}</span>
            </div>
          ))}
          {agentRuns.length === 0 && <div className="text-xs text-white/30">no runs yet</div>}
        </div>

        <div>
          <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-1">Live logs</div>
          <LogTerminal logs={agentLogs} agents={state.agents} runs={state.runs} height="h-56" />
        </div>

        {issueId && (
          <div>
            <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-1">Comments</div>
            <div className="space-y-1.5 max-h-48 overflow-y-auto scroll-thin">
              {comments.map((c) => <div key={c.id} className="text-xs bg-black/25 rounded-md px-2.5 py-1.5"><span className="mono text-[10px] text-accent/80">{c.author}</span> <span className="mono text-[10px] text-white/30">{timeKyiv(c.createdAt)}</span><div className="whitespace-pre-wrap text-white/75">{c.body}</div></div>)}
              {comments.length === 0 && <div className="text-xs text-white/30">no comments</div>}
            </div>
          </div>
        )}
      </div>
      {issueId && (
        <div className="p-3 border-t border-white/5 flex gap-2">
          <input value={steer} onChange={(e) => setSteer(e.target.value)} onKeyDown={(e) => e.key === "Enter" && sendSteer()} placeholder="Steer: comment + wake agent…" className="flex-1 bg-black/40 border border-white/10 rounded-md px-3 py-2 text-xs mono outline-none focus:border-accent" />
          <Btn tone="accent" disabled={busy || !steer.trim()} onClick={sendSteer}>Steer</Btn>
        </div>
      )}
    </aside>
  );
}

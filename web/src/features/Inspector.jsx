import React, { useCallback, useEffect, useRef, useState } from "react";
import { Activity, ArrowRight, Bot, FileText } from "lucide-react";
import { api, statusColor, fmtNum, fmtCost, fmtDur, ago, timeKyiv } from "../App.jsx";
import { deleteIssue } from "../api.js";
import { pushToast } from "../toast.js";
import { ConfirmDeleteButton, CopyButton, DrawerShell, Hint, Input } from "../ui/index.js";
import { StatusPill, Btn, useAction, StuckBadge, FailedBadge } from "../views/CardsView.jsx";
import LiveRunPanel, { runIsActive, diffAbsentReason } from "./LiveRunPanel.jsx";
import { BudgetBars } from "./BudgetBars.jsx";

function WorktreeCard({ run, live }) {
  const diff = live?.diffSummary || run?.diffSummary || null;
  const branch = live?.branch || run?.branch || diff?.branch || null;
  const worktreePath = live?.worktreePath || run?.worktreePath || diff?.worktreePath || null;
  const note = live?.note || run?.note || diff?.note || null;
  if (!branch && !worktreePath && !diff) return null;
  const files = Array.isArray(diff?.changedFiles) ? diff.changedFiles : [];
  const insertions = Number(diff?.insertions || 0);
  const deletions = Number(diff?.deletions || 0);
  return (
    <div className="wt-card glass px-3 py-2">
      <div className="drawer-section-title">Worktree &amp; diff</div>
      <div className="wt-meta">
        {branch && <span className="copy-host inline-flex items-center gap-1"><Hint content={branch} side="top"><span className="adapter-badge">{branch}</span></Hint><CopyButton value={branch} label="Copy branch name" /></span>}
        <span className="mono text-[11px] text-white/70">{files.length} {files.length === 1 ? "file" : "files"}</span>
        <span className="mono text-[11px]"><span className="wt-add">+{insertions}</span> <span className="text-white/30">/</span> <span className="wt-del">-{deletions}</span></span>
      </div>
      {worktreePath && <div className="copy-host flex items-center gap-1 min-w-0"><div className="mono text-[10px] text-white/45 truncate" title={worktreePath}>{worktreePath}</div><CopyButton value={worktreePath} label="Copy worktree path" /></div>}
      {note && <div className="text-[11px] text-white/50">{note}</div>}
      {files.length === 0 && !diff?.diffStat && (
        <div className="text-[11px] text-white/50" data-diff-absent="1">{diffAbsentReason({ status: live?.status || run?.status, branch, summary: diff || (worktreePath ? { worktreePath } : null) })}</div>
      )}
      {(files.length > 0 || diff?.diffStat) && (
        <details className="tech-details">
          <summary className="mono text-[10px] text-white/55">Changed files</summary>
          {files.length > 0 && (
            <ul className="wt-files">
              {files.map((file) => <li key={file} className="mono text-[10px] text-white/70 truncate" title={file}>{file}</li>)}
            </ul>
          )}
          {diff?.diffStat && <pre className="wt-stat">{diff.diffStat}</pre>}
        </details>
      )}
    </div>
  );
}

export default function Inspector({ state, logs, selected, setSelected, onClose, loadLogs, onOpenAnalytics }) {
  const { busy, msg, run } = useAction();
  const [steer, setSteer] = useState("");
  const [comments, setComments] = useState([]);
  const livePanelRef = useRef(null);
  const focusRun = selected.kind === "run" ? state.runs.find((r) => r.id === selected.id) : null;
  const agent = selected.kind === "agent" ? state.agents.find((a) => a.id === selected.id) : null;
  const issue = selected.kind === "issue" ? state.issues.find((i) => i.id === selected.id) : focusRun?.issueId ? state.issues.find((i) => i.id === focusRun.issueId) : null;
  const [issueDetail, setIssueDetail] = useState(null);
  const detailIssueId = issue?.id || null;
  const needsDescription = Boolean(issue && issue.description == null && issue.hasDescription);
  useEffect(() => {
    setIssueDetail(null);
    if (!detailIssueId || !needsDescription) return undefined;
    let cancelled = false;
    api("/api/issues/" + encodeURIComponent(detailIssueId)).then((row) => { if (!cancelled && row && row.id === detailIssueId) setIssueDetail(row); }).catch(() => {});
    return () => { cancelled = true; };
  }, [detailIssueId, needsDescription]);
  const issueDescription = issue?.description ?? (issueDetail && issueDetail.id === detailIssueId ? issueDetail.description : null);

  const issueId = selected.kind === "run" ? null : (issue?.id || agent?.currentIssue?.id || null);
  useEffect(() => {
    if (!issueId) { setComments([]); return; }
    api("/api/issues/" + issueId + "/comments").then(setComments).catch(() => setComments([]));
  }, [issueId, state.generatedAt]);

  useEffect(() => {
    if (selected.kind === "run") loadLogs("?runs=" + encodeURIComponent(selected.id));
    else if (agent) loadLogs("?agent=" + agent.id);
  }, [selected.kind, selected.id, agent?.id]);

  useEffect(() => {
    if (selected.tab === "console" && livePanelRef.current) {
      livePanelRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [selected.kind, selected.id, selected.tab]);

  const agentRuns = agent ? state.runs.filter((r) => r.agentId === agent.id) : state.runs.filter((r) => r.issueId === issue?.id);
  const agentIssues = agent ? state.issues.filter((i) => i.assigneeAgentId === agent.id).slice(0, 12) : [];
  const assignee = issue?.assigneeAgentId ? state.agents.find((a) => a.id === issue.assigneeAgentId) : null;
  const issueRuns = issue ? state.runs.filter((r) => r.issueId === issue.id) : [];
  const diffRun = focusRun
    || (agent ? state.runs.find((r) => r.id === (agent.activeRunId || agent.lastRunId)) : null)
    || issueRuns.find((r) => ["running", "queued", "starting"].includes(r.status))
    || issueRuns.find((r) => r.branch || r.worktreePath || r.diffSummary || r.prUrl)
    || issueRuns[0]
    || null;
  const runLogs = diffRun
    ? logs.filter((l) => l.runId === diffRun.id)
    : agent
      ? logs.filter((l) => l.agentId === agent.id)
      : logs.filter((l) => state.runs.find((r) => r.id === l.runId)?.issueId === issue?.id);
  const [diffLive, setDiffLive] = useState(null);
  const [panelSteer, setPanelSteer] = useState(false);
  const steerIssueId = diffRun?.issueId || issue?.id || agent?.currentIssue?.id || null;
  const steerAgentId = diffRun?.agentId || agent?.id || assignee?.id || null;
  const previewActive = runIsActive(diffRun);
  const onPreview = useCallback((row) => setDiffLive(row), []);
  const onSteerReady = useCallback((ready) => setPanelSteer(Boolean(ready)), []);

  const canDeleteIssue = Boolean(
    issue &&
    (state?.source === "local" || state?.adapter?.id === "local" || state?.mode === "demo" || state?.demo) &&
    issue.status !== "in_progress" &&
    !(state.runs || []).some((r) => r.issueId === issue.id && ["running", "queued", "starting"].includes(r.status))
  );
  const removeIssue = async () => {
    if (!issue) return;
    try {
      await deleteIssue(issue.id);
      pushToast({ ok: true, text: "Deleted " + (issue.identifier || "issue") });
      onClose();
    } catch (e) {
      pushToast({ ok: false, text: e.message || "Could not delete issue" });
    }
  };

  const sendSteer = async () => {
    if (!steerIssueId || !steer.trim()) return;
    await run("steer", "/api/control/issues/" + encodeURIComponent(steerIssueId) + "/steer", { body: steer.trim(), agentId: steerAgentId });
    setSteer("");
    if (issueId) api("/api/issues/" + issueId + "/comments").then(setComments).catch(() => {});
  };

  const kindIcon = selected.kind === "agent"
    ? <Bot size={16} strokeWidth={1.75} />
    : selected.kind === "run"
      ? <Activity size={16} strokeWidth={1.75} />
      : <FileText size={16} strokeWidth={1.75} />;
  const kindTitle = selected.kind === "agent"
    ? (agent?.name || "Agent Inspector")
    : selected.kind === "run"
      ? (focusRun?.issueIdentifier || "Run Inspector")
      : (issue?.identifier || "Issue Inspector");
  const kindSubtitle = selected.kind + " inspector";

  const liveRunSection = (agent || focusRun || issue) ? (
    <div ref={livePanelRef}>
      <LiveRunPanel
        key={diffRun?.id || selected.id}
        runId={diffRun?.id || null}
        status={diffRun?.status || ""}
        stuck={Boolean(diffRun?.stuck)}
        stdoutTail={diffRun?.stdoutTail || ""}
        stderrTail={diffRun?.stderrTail || ""}
        logs={runLogs.length > 0 ? runLogs : null}
        branch={diffLive?.branch || diffRun?.branch || null}
        prUrl={diffLive?.prUrl || diffRun?.prUrl || null}
        diffSummary={diffLive?.diffSummary || diffRun?.diffSummary || null}
        diffStat={diffLive?.diffStat || diffRun?.diffStat || diffLive?.diffSummary?.diffStat || diffRun?.diffSummary?.diffStat || ""}
        steerIssueId={steerIssueId}
        steerAgentId={steerAgentId}
        defaultOpen={selected.kind === "run" || selected.tab === "console" || previewActive}
        tall={selected.kind === "run" || selected.tab === "console"}
        onPreview={onPreview}
        onSteerReady={onSteerReady}
      />
    </div>
  ) : null;

  return (
    <DrawerShell
      open
      mode="docked"
      size="md"
      onClose={onClose}
      icon={kindIcon}
      title={kindTitle}
      subtitle={kindSubtitle}
      label={selected.kind + " inspector"}
      bodyClassName="space-y-4"
      footer={steerIssueId && !panelSteer ? (
        <div className="flex gap-2 w-full">
          <Input value={steer} onChange={(e) => setSteer(e.target.value)} onKeyDown={(e) => e.key === "Enter" && sendSteer()} placeholder={previewActive ? "Steer this run…" : "Comment and wake the agent…"} aria-label="Steer this run" className="flex-1 text-xs mono" />
          <Btn tone="accent" disabled={busy || !steer.trim()} onClick={sendSteer}>Steer</Btn>
        </div>
      ) : null}
    >
      {focusRun && (
        <>
          <div>
            <div className="mono text-accent text-xs">{focusRun.issueIdentifier || focusRun.id} · {focusRun.model || "run"}</div>
            <div className="text-lg font-semibold leading-snug break-words" title={focusRun.issueTitle || "Run"}>{focusRun.issueTitle || "Run"}</div>
            <div className="flex items-center gap-2 mt-1 flex-wrap">
              <StatusPill status={focusRun.status} />
              {focusRun.stuck && <StuckBadge minutes={focusRun.stuckMinutes} />}
              {!focusRun.stuck && focusRun.status === "failed" && <FailedBadge />}
              <span className="mono text-[11px] text-white/45">{fmtDur(focusRun.startedAt || focusRun.createdAt, focusRun.finishedAt)} · {fmtNum((focusRun.inputTokens || 0) + (focusRun.outputTokens || 0))} tok · {fmtCost(focusRun.costCents)}</span>
            </div>
            {focusRun.error && <div className="status-failed text-xs mt-2">{focusRun.error}</div>}
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Btn tone="accent" disabled={!!busy} onClick={() => run("retry", "/api/tasks/" + encodeURIComponent(focusRun.id) + "/retry")}>{busy === "retry" ? "…" : "Retry"}</Btn>
            {["running", "queued", "starting"].includes(focusRun.status) && <Btn tone="danger" disabled={!!busy} onClick={() => run("stop", "/api/tasks/" + encodeURIComponent(focusRun.id) + "/stop")}>{busy === "stop" ? "…" : "Stop"}</Btn>}
            {focusRun.agentId && <Btn disabled={busy} onClick={() => setSelected({ kind: "agent", id: focusRun.agentId })}>Agent</Btn>}
            {focusRun.issueId && <Btn disabled={busy} onClick={() => setSelected({ kind: "issue", id: focusRun.issueId })}>Issue</Btn>}
            {msg && <span className={"mono text-[10px] self-center " + (msg.ok ? "status-done" : "status-failed")}>{msg.text}</span>}
          </div>
          {liveRunSection}
        </>
      )}

      {agent && (
        <>
          <div className="flex items-center justify-between gap-2">
            <div className="mono text-[11px] text-muted-token truncate min-w-0">{agent.title || agent.role}{agent.model ? " · " + agent.model : ""}</div>
            <div className="flex flex-col items-end gap-1">
              <StatusPill status={agent.status} />
              {agent.stuck && <StuckBadge minutes={agent.stuckMinutes} />}
              {!agent.stuck && agent.failed && <FailedBadge />}
            </div>
          </div>
          <div className="grid grid-cols-3 gap-2 mono text-[11px]">
            <div className="inspector-stat"><div className="inspector-stat-label">Tokens</div>{fmtNum(agent.tokens.input + agent.tokens.output)}</div>
            <div className="inspector-stat"><div className="inspector-stat-label">Cost</div>{fmtCost(agent.costCents)}</div>
            <div className="inspector-stat"><div className="inspector-stat-label">Runtime</div>{agent.activeRunId ? fmtDur(agent.activeRunStartedAt) : "idle"}</div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Btn tone="accent" disabled={busy} onClick={() => run("wake", "/api/control/agents/" + agent.id + "/wake")}>Wake</Btn>
            {agent.rawStatus === "paused"
              ? <Btn disabled={busy} onClick={() => run("resume", "/api/control/agents/" + agent.id + "/resume")}>Resume</Btn>
              : <Btn disabled={busy} onClick={() => run("pause", "/api/control/agents/" + agent.id + "/pause")}>Pause</Btn>}
            {agent.activeRunId && <Btn tone="danger" disabled={!!busy} onClick={() => run("stop", "/api/tasks/" + encodeURIComponent(agent.activeRunId) + "/stop")}>{busy === "stop" ? "…" : "Stop"}</Btn>}
            {(agent.stuck || agent.lastRunStatus === "failed") && (agent.stuckRunId || agent.lastRunId) && <Btn tone="accent" disabled={!!busy} onClick={() => run("retry", "/api/tasks/" + encodeURIComponent(agent.stuckRunId || agent.lastRunId) + "/retry")}>{busy === "retry" ? "…" : "Retry"}</Btn>}
            {msg && <span className={"mono text-[10px] self-center " + (msg.ok ? "status-done" : "status-failed")}>{msg.text}</span>}
          </div>
          {liveRunSection}
          <details className="tech-details glass px-3 py-2 mono text-[10.5px] text-white/55">
            <summary className="text-white/60 uppercase tracking-widest text-[10px]">Technical details</summary>
            <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt className="text-white/35">Adapter</dt><dd className="truncate">{agent.adapterType || "—"}</dd>
              <dt className="text-white/35">Model</dt><dd className="truncate">{agent.model || "default"}</dd>
              <dt className="text-white/35">Last heartbeat</dt><dd className="truncate">{agent.lastHeartbeatAt ? ago(agent.lastHeartbeatAt) + " · " + timeKyiv(agent.lastHeartbeatAt) : "never"}</dd>
              <dt className="text-white/35">Raw status</dt><dd className="truncate">{agent.rawStatus || "—"}</dd>
              {agent.cwd && <><dt className="text-white/35">cwd</dt><dd className="truncate" title={agent.cwd}>{agent.cwd}</dd></>}
              <dt className="text-white/35">Agent id</dt><dd className="truncate" title={agent.id}>{agent.id}</dd>
            </dl>
            {(() => {
              const hb = state.activity.filter((x) => x.agentId === agent.id && /^heartbeat\./i.test(x.action || "")).slice(0, 5);
              if (!hb.length) return null;
              return (
                <div className="mt-2 border-t border-white/5 pt-1.5 space-y-0.5">
                  {hb.map((x) => <div key={x.id} className="truncate"><span className="text-white/30">{ago(x.createdAt)}</span> {x.action}</div>)}
                </div>
              );
            })()}
          </details>
          <section className="inspector-section" aria-label="Budget">
            <div className="inspector-section-head">
              <div className="drawer-section-title">Budget</div>
              {onOpenAnalytics && <button type="button" onClick={onOpenAnalytics} className="mono text-[10px] text-accent/90 hover:text-accent inline-flex items-center gap-1">Edit in Analytics <ArrowRight size={12} strokeWidth={1.75} /></button>}
            </div>
            {agent.budget ? <BudgetBars budget={agent.budget} /> : <div className="text-xs text-white/30">no budget data</div>}
            {agent.budget?.enforcedAt && <div className="mono text-[10px] status-failed mt-1">Auto-stopped at limit · {timeKyiv(agent.budget.enforcedAt)}</div>}
          </section>
          <section className="inspector-section" aria-label="Assigned issues">
            <div className="drawer-section-title">Assigned issues</div>
            {agentIssues.map((i) => (
              <button key={i.id} type="button" title={i.identifier + " " + i.title} onClick={() => setSelected({ kind: "issue", id: i.id })} className="w-full text-left flex items-center gap-2 py-1 text-xs hover:text-accent min-w-0">
                <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: statusColor(i.status) }} />
                <span className="mono text-white/50 shrink-0">{i.identifier}</span><span className="truncate min-w-0">{i.title}</span>
              </button>
            ))}
            {agentIssues.length === 0 && <div className="ui-state" role="status">No assigned issues</div>}
          </section>
        </>
      )}

      {selected.kind === "issue" && issue && (
        <>
          <div>
            <div className="mono text-accent text-xs">{issue.identifier} · {issue.priority}</div>
            <div className="text-lg font-semibold leading-snug break-words" title={issue.title}>{issue.title}</div>
            {issueDescription && <div className="text-sm text-white/65 mt-1 whitespace-pre-wrap">{issueDescription}</div>}
            <div className="flex items-center gap-2 mt-1"><StatusPill status={issue.status} />{assignee && <button type="button" className="mono text-[11px] text-white/50 hover:text-accent inline-flex items-center gap-1" onClick={() => setSelected({ kind: "agent", id: assignee.id })}><ArrowRight size={14} strokeWidth={1.75} /> {assignee.name}</button>}</div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {issue.status === "in_review" && <Btn tone="accent" disabled={busy} onClick={() => run("approve", "/api/control/issues/" + issue.id + "/approve")}>Approve <ArrowRight size={14} strokeWidth={1.75} /> done</Btn>}
            {agentRuns.find((r) => ["running", "queued", "starting"].includes(r.status)) && <Btn tone="danger" disabled={!!busy} onClick={() => run("stop", "/api/tasks/" + encodeURIComponent(issue.id) + "/stop")}>{busy === "stop" ? "…" : "Stop"}</Btn>}
            {(issue.status === "blocked" || agentRuns.some((r) => r.stuck || r.status === "failed")) && <Btn tone="accent" disabled={!!busy} onClick={() => run("retry", "/api/tasks/" + encodeURIComponent(issue.id) + "/retry")}>{busy === "retry" ? "…" : "Retry"}</Btn>}
            {canDeleteIssue && <ConfirmDeleteButton label="Delete" confirmLabel="Delete issue" onConfirm={removeIssue} />}
          </div>
          {liveRunSection}
        </>
      )}

      {diffRun && <WorktreeCard run={diffRun} live={diffLive} />}

      <section className="inspector-section" aria-label="Recent runs">
        <div className="drawer-section-title">Recent runs</div>
        <div className="space-y-1">
          {agentRuns.slice(0, 8).map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setSelected({ kind: "run", id: r.id, tab: "console" })}
              className={"w-full text-left flex items-center gap-2 px-2 py-1.5 rounded-md mono text-[11px] hover:bg-white/5 min-w-0" + (diffRun?.id === r.id ? " bg-white/5" : "")}
              data-run-row={r.id}
            >
              <span className="shrink-0" style={{ color: statusColor(r.status) }}>{r.status}{r.stuck ? " · STUCK" : ""}</span>
              <span className="truncate flex-1 min-w-0" title={(r.issueIdentifier || "") + " " + (r.issueTitle || "")}>{r.issueIdentifier || ""} {r.issueTitle || ""}</span>
              <span className="shrink-0 text-white/45">{fmtDur(r.startedAt || r.createdAt, r.finishedAt)}</span>
            </button>
          ))}
          {agentRuns.length === 0 && <div className="ui-state" role="status">No runs yet</div>}
        </div>
      </section>

      {issueId && (
        <section className="inspector-section" aria-label="Comments">
          <div className="drawer-section-title">Comments</div>
          <div className="space-y-1.5 max-h-48 overflow-y-auto scroll-thin">
            {comments.map((c) => <div key={c.id} className="text-xs bg-black/25 rounded-md px-2.5 py-1.5"><span className="mono text-[10px] text-accent/80">{c.author}</span> <span className="mono text-[10px] text-white/30">{timeKyiv(c.createdAt)}</span><div className="whitespace-pre-wrap text-white/75">{c.body}</div></div>)}
            {comments.length === 0 && <div className="ui-state" role="status">No comments</div>}
          </div>
        </section>
      )}
    </DrawerShell>
  );
}

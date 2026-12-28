import React, { useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, Pause, Users } from "lucide-react";
import { api, statusColor, fmtNum, fmtCost, fmtDur, ago } from "../App.jsx";
import { pushToast } from "../toast.js";
import { Badge, Button, CopyButton, Hint } from "../ui/index.js";

const SEMANTIC = {
  running: "running",
  idle: "idle",
  active: "idle",
  succeeded: "idle",
  paused: "paused",
  error: "error",
  failed: "error",
};

export function StatusPill({ status }) {
  const variant = SEMANTIC[status];
  const c = statusColor(status);
  const style = variant ? undefined : { color: c, borderColor: c + "66", background: c + "14" };
  return (
    <Badge variant={variant || "paused"} dot pulse={status === "running"} style={style}>
      {status || "unknown"}
    </Badge>
  );
}

export function StuckBadge({ minutes }) {
  return (
    <Hint content={minutes ? "Silent for " + minutes + "m" : "Run appears stuck"} side="top">
      <Badge variant="stuck">
        STUCK{minutes ? " " + minutes + "m" : ""}
      </Badge>
    </Hint>
  );
}

export function FailedBadge() {
  return (
    <Hint content="Latest run failed" side="top">
      <Badge variant="error">
        FAILED
      </Badge>
    </Hint>
  );
}

export function useAction() {
  const [busy, setBusy] = useState(null);
  const [msg, setMsg] = useState(null);
  const lock = useRef(false);
  const run = async (key, path, body) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(key); setMsg(null);
    try {
      await api(path, { method: "POST", body: JSON.stringify(body || {}) });
      const text = key;
      setMsg({ ok: true, text });
      pushToast({ ok: true, text });
    } catch (e) {
      setMsg({ ok: false, text: e.message });
      pushToast({ ok: false, text: e.message });
    } finally {
      lock.current = false;
      setBusy(null);
      setTimeout(() => setMsg(null), 4000);
    }
  };
  return { busy, msg, run };
}

const TONE = { accent: "primary", danger: "danger", default: "secondary" };

export function Btn({ children, onClick, tone = "default", disabled, title }) {
  const btn = <Button variant={TONE[tone] || "secondary"} size="sm" disabled={disabled} onClick={onClick}>{children}</Button>;
  return title ? <Hint content={title} side="top">{btn}</Hint> : btn;
}

function resolveModelLabel(a) {
  if (a.model) return a.model;
  if (a.cli) return a.cli;
  if (a.adapterType) return String(a.adapterType).replace(/^local:/, "");
  return "—";
}

function AgentCard({ a, state, setSelected }) {
  const { busy, msg, run } = useAction();
  const runs = state.runs.filter((r) => r.agentId === a.id);
  const activity = state.activity.filter((x) => x.agentId === a.id && !/^(heartbeat\.|agent\.woke)/i.test(x.action || "")).slice(0, 3);
  const c = statusColor(a.status);
  const paused = a.rawStatus === "paused";
  const projNames = state.projects.filter((p) => a.projectIds.includes(p.id)).map((p) => p.name);
  const modelLabel = resolveModelLabel(a);
  const modelHint = [a.cli && "CLI: " + a.cli, a.model && "Model: " + a.model, a.adapterType && "Adapter: " + a.adapterType].filter(Boolean).join(" · ") || "Configured runner / model";
  const subtitle = (a.title || a.role || "agent") + (projNames.length ? " · " + projNames.join(", ") : "");

  return (
    <div className={"glass glass-hover agent-card copy-host min-w-0 max-w-full p-4 flex flex-col gap-3 " + (a.status === "running" ? "glow-running" : "")}>
      <div className="flex items-start justify-between gap-2 min-w-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-md flex items-center justify-center mono font-bold text-sm border shrink-0" style={{ borderColor: c + "66", background: c + "18", color: c }}>
            {a.name.replace(/^Multimodal\s*/i, "").slice(0, 2).toUpperCase()}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1 min-w-0">
              <Hint content={a.name} side="top">
                <div className="font-semibold truncate">{a.name}</div>
              </Hint>
              <CopyButton value={a.id} label={"Copy agent ID (" + a.id + ")"} />
            </div>
            <Hint content={subtitle} side="bottom">
              <div className="mono text-[11px] text-white/45 truncate">{subtitle}</div>
            </Hint>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5 shrink-0">
          {a.stuck && <StuckBadge minutes={a.stuckMinutes} />}
          {!a.stuck && a.failed && <FailedBadge />}
          <StatusPill status={a.status} />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 mono text-[11px]">
        <div className="bg-black/25 rounded-md px-2.5 py-1.5">
          <div className="text-white/35 text-[10px] uppercase tracking-wider">Last active</div>
          <div className="truncate">{ago(a.lastHeartbeatAt)}</div>
        </div>
        <Hint content={modelHint} side="top">
          <div className="bg-black/25 rounded-md px-2.5 py-1.5 min-w-0">
            <div className="text-white/35 text-[10px] uppercase tracking-wider">{a.model ? "Model" : "Runner"}</div>
            <div className="truncate">{modelLabel}</div>
          </div>
        </Hint>
        <div className="bg-black/25 rounded-md px-2.5 py-1.5">
          <div className="text-white/35 text-[10px] uppercase tracking-wider">Tokens in/out</div>
          <div>{fmtNum(a.tokens.input)} / {fmtNum(a.tokens.output)}</div>
        </div>
        <div className="bg-black/25 rounded-md px-2.5 py-1.5">
          <div className="text-white/35 text-[10px] uppercase tracking-wider">Cost · runs</div>
          <div>{fmtCost(a.costCents)} · {a.runsTotal}</div>
        </div>
      </div>

      <div className="text-xs">
        <div className="mono text-[10px] uppercase tracking-wider text-white/35 mb-1">Current issue</div>
        {a.currentIssue ? (
          <Hint content={a.currentIssue.identifier + " " + a.currentIssue.title} side="top">
            <button type="button" onClick={() => setSelected({ kind: "issue", id: a.currentIssue.id })} className="text-left w-full min-w-0 truncate block hover:text-accent">
              <span className="mono text-accent/90">{a.currentIssue.identifier}</span> <span className="text-white/80">{a.currentIssue.title}</span>
            </button>
          </Hint>
        ) : <span className="text-white/35">no active issue</span>}
        <div className="mono text-[11px] text-white/40 mt-1">
          {a.activeRunId ? "run " + fmtDur(a.activeRunStartedAt) : (a.lastRunStatus ? "last run " + a.lastRunStatus : "standby")}
        </div>
        {a.errorReason && (
          <Hint content={a.errorReason} side="top">
            <div className="text-red-300 text-[11px] mt-1 truncate flex items-center gap-1"><AlertTriangle size={14} strokeWidth={1.75} className="shrink-0" /> {a.errorReason}</div>
          </Hint>
        )}
        {paused && a.pauseReason && <div className="text-yellow-300 text-[11px] mt-1 truncate flex items-center gap-1"><Pause size={14} strokeWidth={1.75} className="shrink-0" /> {a.pauseReason}</div>}
      </div>

      {activity.length > 0 && (
        <div className="border-t border-white/5 pt-2 space-y-0.5">
          {activity.map((x) => <div key={x.id} className="mono text-[11px] text-white/45 truncate"><span className="text-white/25">{ago(x.createdAt)}</span> {x.action}</div>)}
        </div>
      )}

      <div className="agent-card-actions mt-auto flex flex-wrap items-center gap-1.5 pt-1">
        <Btn tone="accent" disabled={busy || a.status === "running"} onClick={() => run("wake", "/api/control/agents/" + a.id + "/wake")}>{busy === "wake" ? "…" : "Wake"}</Btn>
        {a.activeRunId && <Btn tone="danger" disabled={!!busy} onClick={() => run("stop", "/api/tasks/" + encodeURIComponent(a.activeRunId) + "/stop")}>{busy === "stop" ? "…" : "Stop"}</Btn>}
        {(a.stuck || a.lastRunStatus === "failed") && (a.stuckRunId || a.lastRunId) && <Btn tone="accent" disabled={!!busy} onClick={() => run("retry", "/api/tasks/" + encodeURIComponent(a.stuckRunId || a.lastRunId) + "/retry")}>{busy === "retry" ? "…" : "Retry"}</Btn>}
        <div className="hover-reveal-actions flex flex-wrap items-center gap-1.5">
          {paused
            ? <Btn disabled={busy} onClick={() => run("resume", "/api/control/agents/" + a.id + "/resume")}>Resume</Btn>
            : <Btn disabled={busy} onClick={() => run("pause", "/api/control/agents/" + a.id + "/pause")}>Pause</Btn>}
          <Btn onClick={() => setSelected({ kind: "agent", id: a.id, tab: "console" })}>Console</Btn>
          <Btn onClick={() => setSelected({ kind: "agent", id: a.id })}>Inspect</Btn>
        </div>
        {msg && <span className={"mono text-[10px] ml-auto truncate inline-flex items-center gap-1 " + (msg.ok ? "text-green-300" : "text-red-300")}>{msg.ok && <Check size={14} strokeWidth={1.75} className="shrink-0" />}{msg.text}</span>}
      </div>
      <div className="agent-card-runs" aria-hidden={runs.length === 0}>
        {runs.slice(0, 12).map((r) => (
          <Hint key={r.id} content={r.status + (r.issueIdentifier ? " · " + r.issueIdentifier : "")} side="top">
            <span className="rounded-md" style={{ background: statusColor(r.status), opacity: 0.8 }} />
          </Hint>
        ))}
      </div>
    </div>
  );
}

const NOISE_RE = /^(heartbeat\.|agent\.woke)/i;

function eventDetails(event) {
  return event?.details && typeof event.details === "object" ? event.details : {};
}

function activityGroupKey(event, runsById, issues) {
  const details = eventDetails(event);
  const missionId = details.missionId || details.mission_id || (String(event.entityType || "").toLowerCase() === "mission" ? event.entityId : null);
  if (missionId) return { kind: "mission", id: String(missionId) };

  const run = (event.runId && runsById.get(event.runId))
    || (String(event.entityType || "") === "heartbeat_run" && event.entityId ? runsById.get(event.entityId) : null);
  let issueId = (String(event.entityType || "").toLowerCase() === "issue" && event.entityId) || details.issueId || details.issue_id || run?.issueId || null;
  if (!issueId && (details.issue || details.identifier)) {
    const token = String(details.issue || details.identifier);
    const found = issues.find((issue) => issue.identifier === token || issue.id === token);
    if (found) issueId = found.id;
  }
  if (issueId) return { kind: "issue", id: String(issueId) };

  const runId = run?.id || event.runId || (String(event.entityType || "") === "heartbeat_run" ? event.entityId : null);
  if (runId) return { kind: "run", id: String(runId) };
  if (event.agentId) return { kind: "agent", id: String(event.agentId) };
  return { kind: "event", id: String(event.id || event.action || "activity") };
}

function groupLabel(group, issuesById, runsById, agentsById) {
  if (group.kind === "issue") {
    const issue = issuesById.get(group.id);
    if (issue) return [issue.identifier, issue.title].filter(Boolean).join(" ") || "Task";
    const ident = eventDetails(group.latest).identifier || eventDetails(group.latest).issue;
    return ident ? String(ident) : "Task";
  }
  if (group.kind === "mission") {
    const title = eventDetails(group.latest).title || eventDetails(group.latest).missionTitle || eventDetails(group.latest).name;
    return title ? "Mission · " + title : "Mission";
  }
  if (group.kind === "run") {
    const run = runsById.get(group.id);
    if (run?.issueIdentifier) return [run.issueIdentifier, run.issueTitle || run.task].filter(Boolean).join(" ");
    return "Run " + String(group.id).slice(0, 8);
  }
  if (group.kind === "agent") return agentsById.get(group.id)?.name || "Agent";
  return group.latest?.action || "Activity";
}

export default function CardsView({ state, setSelected, onOpenMission }) {
  const [showHeartbeats, setShowHeartbeats] = useState(false);
  const agents = [...state.agents].sort((a, b) => (a.status === "running" ? -1 : 0) - (b.status === "running" ? -1 : 0) || a.name.localeCompare(b.name));
  const noiseCount = useMemo(() => state.activity.filter((x) => NOISE_RE.test(x.action || "")).length, [state.activity]);
  const activityGroups = useMemo(() => {
    const source = showHeartbeats ? state.activity : state.activity.filter((x) => !NOISE_RE.test(x.action || ""));
    const runs = state.runs || [];
    const issues = state.issues || [];
    const runsById = new Map(runs.map((run) => [run.id, run]));
    const issuesById = new Map(issues.map((issue) => [issue.id, issue]));
    const agentsById = new Map((state.agents || []).map((agent) => [agent.id, agent]));
    const order = [];
    const grouped = new Map();
    for (const event of source || []) {
      const key = activityGroupKey(event, runsById, issues);
      const id = key.kind + ":" + key.id;
      let group = grouped.get(id);
      if (!group) {
        group = { ...key, key: id, count: 0, latest: event };
        grouped.set(id, group);
        order.push(group);
      }
      group.count += 1;
    }
    return order.slice(0, 24).map((group) => {
      const agent = agentsById.get(group.latest.agentId);
      return {
        ...group,
        label: groupLabel(group, issuesById, runsById, agentsById),
        who: agent?.name || group.latest.actorType || "",
      };
    });
  }, [state.activity, state.runs, state.issues, state.agents, showHeartbeats]);

  const openGroup = (group) => {
    if (group.kind === "mission") {
      onOpenMission?.(group.id);
      return;
    }
    if (group.kind === "issue" || group.kind === "run" || group.kind === "agent") {
      setSelected?.({ kind: group.kind, id: group.id });
    }
  };

  return (
    <div className="h-full min-w-0 overflow-y-auto overflow-x-hidden scroll-thin p-3 sm:p-4 lg:p-6 space-y-5">
      {agents.length === 0 ? (
        <div className="glass p-10 text-center text-white/40 mono text-sm flex flex-col items-center gap-2"><Users size={16} strokeWidth={1.75} /> No agents for this filter.</div>
      ) : (
        <div className="grid gap-4 grid-cols-[minmax(0,1fr)] sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {agents.map((a) => <AgentCard key={a.id} a={a} state={state} setSelected={setSelected} />)}
        </div>
      )}
      <div className="glass p-4 min-w-0">
        <div className="flex items-center justify-between gap-2 mb-2">
          <div className="mono text-[10px] uppercase tracking-widest text-white/40">Recent activity</div>
          {noiseCount > 0 && (
            <button
              type="button"
              onClick={() => setShowHeartbeats((v) => !v)}
              className="mono text-[10px] text-white/45 hover:text-white px-1.5 py-0.5 rounded border border-white/10"
              aria-pressed={showHeartbeats}
            >
              {showHeartbeats ? "Hide heartbeats" : "Show heartbeats (" + noiseCount + ")"}
            </button>
          )}
        </div>
        <div className="space-y-1 max-h-80 overflow-y-auto scroll-thin">
          {activityGroups.map((group) => {
            const interactive = group.kind === "mission" || group.kind === "issue" || group.kind === "run" || group.kind === "agent";
            const label = group.label + (group.count > 1 ? ", " + group.count + " events" : "") + (group.latest?.action ? ", latest " + group.latest.action : "");
            const body = (
              <>
                <span className="activity-group-title">
                  <span className="truncate">{group.label}</span>
                  {group.count > 1 && <span className="activity-count mono shrink-0">{group.count}</span>}
                </span>
                <span className="activity-group-meta mono truncate">
                  <span className="text-white/25">{ago(group.latest?.createdAt)}</span>{" "}
                  {group.who && <span className="text-white/80">{group.who} </span>}
                  {group.latest?.action}
                </span>
              </>
            );
            if (!interactive) return <div key={group.key} className="activity-group">{body}</div>;
            return (
              <button key={group.key} type="button" className="activity-group" onClick={() => openGroup(group)} aria-label={label}>
                {body}
              </button>
            );
          })}
          {activityGroups.length === 0 && (
            <div className="text-white/35 text-xs py-2">
              {noiseCount > 0 ? "Only routine heartbeats recorded." : "No activity yet."}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

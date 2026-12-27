import React, { useRef, useState } from "react";
import { AlertTriangle, Check, Pause, Users } from "lucide-react";
import { api, statusColor, fmtNum, fmtCost, fmtDur, ago } from "../App.jsx";
import { pushToast } from "../toast.js";
import { Badge, Button } from "../ui/index.js";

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
    <Badge variant="stuck" title={minutes ? "silent " + minutes + "m" : "stuck"}>
      STUCK{minutes ? " " + minutes + "m" : ""}
    </Badge>
  );
}

export function FailedBadge() {
  return (
    <Badge variant="error" title="latest run failed">
      FAILED
    </Badge>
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
  return <Button variant={TONE[tone] || "secondary"} size="sm" title={title} disabled={disabled} onClick={onClick}>{children}</Button>;
}

function AgentCard({ a, state, setSelected }) {
  const { busy, msg, run } = useAction();
  const runs = state.runs.filter((r) => r.agentId === a.id);
  const activity = state.activity.filter((x) => x.agentId === a.id && !/^heartbeat\./i.test(x.action || "")).slice(0, 3);
  const c = statusColor(a.status);
  const paused = a.rawStatus === "paused";
  const projNames = state.projects.filter((p) => a.projectIds.includes(p.id)).map((p) => p.name);
  return (
    <div className={"glass glass-hover agent-card min-w-0 max-w-full p-4 flex flex-col gap-3 " + (a.status === "running" ? "glow-running" : "")}>
      <div className="flex items-start justify-between gap-2 min-w-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-md flex items-center justify-center mono font-bold text-sm border" style={{ borderColor: c + "66", background: c + "18", color: c }}>
            {a.name.replace(/^Multimodal\s*/i, "").slice(0, 2).toUpperCase()}
          </div>
          <div className="min-w-0">
            <div className="font-semibold truncate">{a.name}</div>
            <div className="mono text-[11px] text-white/45 truncate">{a.title || a.role || "agent"}{projNames.length ? " · " + projNames.join(", ") : ""}</div>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5 shrink min-w-0">
          {a.stuck && <StuckBadge minutes={a.stuckMinutes} />}
          {!a.stuck && a.failed && <FailedBadge />}
          <StatusPill status={a.status} />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 mono text-[11px]">
        <div className="bg-black/25 rounded-md px-2.5 py-1.5"><div className="text-white/35 text-[9.5px] uppercase tracking-wider">Last active</div><div className="truncate">{ago(a.lastHeartbeatAt)}</div></div>
        <div className="bg-black/25 rounded-md px-2.5 py-1.5"><div className="text-white/35 text-[9.5px] uppercase tracking-wider">Model</div><div className="truncate">{a.model || "—"}</div></div>
        <div className="bg-black/25 rounded-md px-2.5 py-1.5"><div className="text-white/35 text-[9.5px] uppercase tracking-wider">Tokens in/out</div><div>{fmtNum(a.tokens.input)} / {fmtNum(a.tokens.output)}</div></div>
        <div className="bg-black/25 rounded-md px-2.5 py-1.5"><div className="text-white/35 text-[9.5px] uppercase tracking-wider">Cost · runs</div><div>{fmtCost(a.costCents)} · {a.runsTotal}</div></div>
      </div>

      <div className="text-xs">
        <div className="mono text-[9.5px] uppercase tracking-wider text-white/35 mb-1">Current issue</div>
        {a.currentIssue ? (
          <button type="button" title={a.currentIssue.identifier + " " + a.currentIssue.title} onClick={() => setSelected({ kind: "issue", id: a.currentIssue.id })} className="text-left w-full min-w-0 truncate block hover:text-accent">
            <span className="mono text-accent/90">{a.currentIssue.identifier}</span> <span className="text-white/80">{a.currentIssue.title}</span>
          </button>
        ) : <span className="text-white/35">no active issue</span>}
        <div className="mono text-[10.5px] text-white/40 mt-1">
          {a.activeRunId ? "run " + fmtDur(a.activeRunStartedAt) : "idle"}
          {a.lastRunStatus && !a.activeRunId ? " · last run " + a.lastRunStatus : ""}
        </div>
        {a.errorReason && <div className="text-red-300 text-[11px] mt-1 truncate flex items-center gap-1" title={a.errorReason}><AlertTriangle size={14} strokeWidth={1.75} /> {a.errorReason}</div>}
        {paused && a.pauseReason && <div className="text-yellow-300 text-[11px] mt-1 truncate flex items-center gap-1"><Pause size={14} strokeWidth={1.75} /> {a.pauseReason}</div>}
      </div>

      {activity.length > 0 && (
        <div className="border-t border-white/5 pt-2 space-y-0.5">
          {activity.map((x) => <div key={x.id} className="mono text-[10.5px] text-white/45 truncate"><span className="text-white/25">{ago(x.createdAt)}</span> {x.action}</div>)}
        </div>
      )}

      <div className="agent-card-actions mt-auto flex flex-wrap items-center gap-1.5 pt-1">
        <Btn tone="accent" disabled={busy || a.status === "running"} onClick={() => run("wake", "/api/control/agents/" + a.id + "/wake")}>{busy === "wake" ? "…" : "Wake"}</Btn>
        {paused
          ? <Btn disabled={busy} onClick={() => run("resume", "/api/control/agents/" + a.id + "/resume")}>Resume</Btn>
          : <Btn disabled={busy} onClick={() => run("pause", "/api/control/agents/" + a.id + "/pause")}>Pause</Btn>}
        {a.activeRunId && <Btn tone="danger" disabled={!!busy} onClick={() => run("stop", "/api/tasks/" + encodeURIComponent(a.activeRunId) + "/stop")}>{busy === "stop" ? "…" : "Stop"}</Btn>}
        {(a.stuck || a.lastRunStatus === "failed") && (a.stuckRunId || a.lastRunId) && <Btn tone="accent" disabled={!!busy} onClick={() => run("retry", "/api/tasks/" + encodeURIComponent(a.stuckRunId || a.lastRunId) + "/retry")}>{busy === "retry" ? "…" : "Retry"}</Btn>}
        <Btn onClick={() => setSelected({ kind: "agent", id: a.id, tab: "console" })}>Console</Btn>
        <Btn onClick={() => setSelected({ kind: "agent", id: a.id })}>Inspect</Btn>
        {msg && <span className={"mono text-[10px] ml-auto truncate inline-flex items-center gap-1 " + (msg.ok ? "text-green-300" : "text-red-300")}>{msg.ok && <Check size={14} strokeWidth={1.75} />}{msg.text}</span>}
      </div>
      <div className="agent-card-runs" aria-hidden={runs.length === 0}>{runs.slice(0, 12).map((r) => <span key={r.id} title={r.status} className="rounded-md" style={{ background: statusColor(r.status), opacity: 0.8 }} />)}</div>
    </div>
  );
}

export default function CardsView({ state, setSelected }) {
  const agents = [...state.agents].sort((a, b) => (a.status === "running" ? -1 : 0) - (b.status === "running" ? -1 : 0) || a.name.localeCompare(b.name));
  return (
    <div className="h-full min-w-0 overflow-y-auto overflow-x-hidden scroll-thin p-3 sm:p-4 lg:p-6 space-y-5">
      {state.mode === "idle" && (
        <div className="glass px-4 py-2.5 mono text-[11px] text-white/55 flex items-center gap-2"><span className="w-2 h-2 rounded-full bg-emerald-400" /> {state.adapter?.id === "local" ? "Swarm idle — no active runs right now. Showing the local CLI runner." : state.adapter?.id === "demo" ? "Swarm idle — no active runs right now. Showing the demo sandbox." : "Swarm idle — no active runs right now. Showing live Paperclip state."}</div>
      )}
      {agents.length === 0 ? (
        <div className="glass p-10 text-center text-white/40 mono text-sm flex flex-col items-center gap-2"><Users size={18} strokeWidth={1.75} /> No agents for this filter.</div>
      ) : (
        <div className="grid gap-4 grid-cols-[minmax(0,1fr)] sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {agents.map((a) => <AgentCard key={a.id} a={a} state={state} setSelected={setSelected} />)}
        </div>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)] lg:grid-cols-2 gap-4">
        <div className="glass p-4 min-w-0">
          <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-2">Projects</div>
          <div className="space-y-2">
            {state.projects.map((p) => {
              const iss = state.issues.filter((i) => i.projectId === p.id);
              return (
                <div key={p.id} className="flex items-start justify-between gap-3 border-b border-white/5 pb-2">
                  <div className="min-w-0">
                    <div className="font-medium text-sm">{p.name}</div>
                    <div className="text-[11px] text-white/40 line-clamp-2">{p.description}</div>
                    {p.workspaces?.map((w) => <div key={w.id} className="mono text-[10.5px] text-accent/80 truncate">{w.repoUrl} {w.ref ? "@" + w.ref : ""}</div>)}
                  </div>
                  <div className="mono text-[11px] text-white/50 shrink-0">{iss.filter((i) => !["done", "cancelled"].includes(i.status)).length} open · {iss.filter((i) => i.status === "done").length} done{iss.some((i) => i.status === "cancelled") ? " · " + iss.filter((i) => i.status === "cancelled").length + " cancelled" : ""}</div>
                </div>
              );
            })}
          </div>
        </div>
        <div className="glass p-4 min-w-0">
          <div className="mono text-[10px] uppercase tracking-widest text-white/40 mb-2">Recent activity</div>
          <div className="space-y-1 max-h-72 overflow-y-auto scroll-thin">
            {state.activity.slice(0, 30).map((x) => {
              const ag = state.agents.find((a) => a.id === x.agentId);
              return <div key={x.id} className="mono text-[11px] text-white/55 truncate"><span className="text-white/25">{ago(x.createdAt)}</span> <span className="text-white/80">{ag?.name || x.actorType}</span> {x.action} <span className="text-white/30">{x.entityType}</span></div>;
            })}
            {state.activity.length === 0 && <div className="text-white/30 text-xs">No activity yet.</div>}
          </div>
        </div>
      </div>
    </div>
  );
}

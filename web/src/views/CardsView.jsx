import React, { useRef, useState } from "react";
import { api, statusColor, fmtNum, fmtCost, fmtDur, ago } from "../App.jsx";
import { pushToast } from "../toast.js";

export function StatusPill({ status }) {
  const c = statusColor(status);
  return (
    <span className="mono text-[10px] uppercase tracking-wider px-2 py-0.5 rounded-md border flex items-center gap-1.5" style={{ color: c, borderColor: c + "66", background: c + "14" }}>
      <span className={"w-1.5 h-1.5 rounded-full " + (status === "running" ? "pulse" : "")} style={{ background: c }} />
      {status || "unknown"}
    </span>
  );
}

export function StuckBadge({ minutes }) {
  return (
    <span className="mono text-[10px] tracking-wider px-1.5 py-0.5 rounded-md border border-amber-400/70 text-amber-200 bg-amber-400/10" title={minutes ? "silent " + minutes + "m" : "stuck"}>
      STUCK{minutes ? " " + minutes + "m" : ""}
    </span>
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
      const text = key + " ✓";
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

export function Btn({ children, onClick, tone = "default", disabled, title }) {
  const cls = tone === "accent" ? "bg-accent/15 border-accent/40 text-orange-300 hover:bg-accent/25"
    : tone === "danger" ? "bg-red-500/10 border-red-500/40 text-red-300 hover:bg-red-500/20"
    : "bg-white/5 border-white/10 text-white/75 hover:bg-white/10";
  return <button type="button" title={title} disabled={disabled} onClick={onClick} className={"mono text-[11px] px-2.5 py-1 rounded-md border disabled:opacity-40 " + cls}>{children}</button>;
}

function AgentCard({ a, state, setSelected }) {
  const { busy, msg, run } = useAction();
  const runs = state.runs.filter((r) => r.agentId === a.id);
  const activity = state.activity.filter((x) => x.agentId === a.id).slice(0, 3);
  const c = statusColor(a.status);
  const paused = a.rawStatus === "paused";
  const projNames = state.projects.filter((p) => a.projectIds.includes(p.id)).map((p) => p.name);
  return (
    <div className={"glass glass-hover p-4 flex flex-col gap-3 " + (a.status === "running" ? "glow-running" : "")}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-md flex items-center justify-center mono font-bold text-sm border" style={{ borderColor: c + "66", background: c + "18", color: c }}>
            {a.name.replace(/^Multimodal\s*/i, "").slice(0, 2).toUpperCase()}
          </div>
          <div className="min-w-0">
            <div className="font-semibold truncate">{a.name}</div>
            <div className="mono text-[11px] text-white/45 truncate">{a.title || a.role || "agent"}{projNames.length ? " · " + projNames.join(", ") : ""}</div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {a.stuck && <StuckBadge minutes={a.stuckMinutes} />}
          <StatusPill status={a.status} />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 mono text-[11px]">
        <div className="bg-black/25 rounded-md px-2.5 py-1.5"><div className="text-white/35 text-[9.5px] uppercase tracking-wider">Adapter</div><div>{a.adapterType || "—"}</div></div>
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
          {a.activeRunId ? "run " + fmtDur(a.activeRunStartedAt) : "last heartbeat " + ago(a.lastHeartbeatAt)}
          {a.lastRunStatus && !a.activeRunId ? " · last run " + a.lastRunStatus : ""}
        </div>
        {a.errorReason && <div className="text-red-300 text-[11px] mt-1 truncate" title={a.errorReason}>⚠ {a.errorReason}</div>}
        {paused && a.pauseReason && <div className="text-yellow-300 text-[11px] mt-1 truncate">⏸ {a.pauseReason}</div>}
      </div>

      {activity.length > 0 && (
        <div className="border-t border-white/5 pt-2 space-y-0.5">
          {activity.map((x) => <div key={x.id} className="mono text-[10.5px] text-white/45 truncate"><span className="text-white/25">{ago(x.createdAt)}</span> {x.action}</div>)}
        </div>
      )}

      <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
        <Btn tone="accent" disabled={busy || a.status === "running"} onClick={() => run("wake", "/api/control/agents/" + a.id + "/wake")}>{busy === "wake" ? "…" : "Wake"}</Btn>
        {paused
          ? <Btn disabled={busy} onClick={() => run("resume", "/api/control/agents/" + a.id + "/resume")}>Resume</Btn>
          : <Btn disabled={busy} onClick={() => run("pause", "/api/control/agents/" + a.id + "/pause")}>Pause</Btn>}
        {a.activeRunId && <Btn tone="danger" disabled={!!busy} onClick={() => run("stop", "/api/tasks/" + encodeURIComponent(a.activeRunId) + "/stop")}>{busy === "stop" ? "…" : "Stop"}</Btn>}
        {(a.stuck || a.lastRunStatus === "failed") && (a.stuckRunId || a.lastRunId) && <Btn tone="accent" disabled={!!busy} onClick={() => run("retry", "/api/tasks/" + encodeURIComponent(a.stuckRunId || a.lastRunId) + "/retry")}>{busy === "retry" ? "…" : "Retry"}</Btn>}
        <Btn onClick={() => setSelected({ kind: "agent", id: a.id, tab: "console" })}>Console</Btn>
        <Btn onClick={() => setSelected({ kind: "agent", id: a.id })}>Inspect</Btn>
        {msg && <span className={"mono text-[10px] ml-auto truncate " + (msg.ok ? "text-green-300" : "text-red-300")}>{msg.text}</span>}
      </div>
      {runs.length > 0 && <div className="flex gap-1">{runs.slice(0, 12).map((r) => <span key={r.id} title={r.status} className="h-1 flex-1 rounded-md" style={{ background: statusColor(r.status), opacity: 0.8 }} />)}</div>}
    </div>
  );
}

export default function CardsView({ state, setSelected }) {
  const agents = [...state.agents].sort((a, b) => (a.status === "running" ? -1 : 0) - (b.status === "running" ? -1 : 0) || a.name.localeCompare(b.name));
  return (
    <div className="h-full min-w-0 overflow-y-auto overflow-x-hidden scroll-thin p-4 lg:p-6 space-y-5">
      {state.mode === "idle" && (
        <div className="glass px-4 py-2.5 mono text-[11px] text-white/55 flex items-center gap-2"><span className="w-2 h-2 rounded-full bg-emerald-400" /> Swarm idle — no active grok_local runs right now. Showing live Paperclip state.</div>
      )}
      {agents.length === 0 ? (
        <div className="glass p-10 text-center text-white/40 mono text-sm">No agents for this filter.</div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {agents.map((a) => <AgentCard key={a.id} a={a} state={state} setSelected={setSelected} />)}
        </div>
      )}
      <div className="grid lg:grid-cols-2 gap-4">
        <div className="glass p-4">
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
                  <div className="mono text-[11px] text-white/50 shrink-0">{iss.filter((i) => !["done", "cancelled"].includes(i.status)).length} open · {iss.filter((i) => i.status === "done").length} done</div>
                </div>
              );
            })}
          </div>
        </div>
        <div className="glass p-4">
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

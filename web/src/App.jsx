import React, { useEffect, useMemo, useRef, useState, useCallback } from "react";
import CardsView from "./views/CardsView.jsx";
import Swarm3D from "./views/Swarm3D.jsx";
import MatrixView from "./views/MatrixView.jsx";
import Inspector from "./components/Inspector.jsx";

export const STATUS_COLORS = {
  running: "#ff5500",
  idle: "#3ddc97",
  active: "#3ddc97",
  paused: "#f5c542",
  error: "#ff3b5c",
  pending_approval: "#a78bfa",
  terminated: "#555a68",
  queued: "#38bdf8",
  succeeded: "#3ddc97",
  failed: "#ff3b5c",
  cancelled: "#8b90a0",
  timed_out: "#f5c542",
};
export const statusColor = (s) => STATUS_COLORS[s] || "#8b90a0";

export function fmtNum(n) {
  n = Number(n || 0);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}
export function fmtCost(c) { return "$" + (Number(c || 0) / 100).toFixed(2); }
export function fmtDur(from, to) {
  if (!from) return "—";
  const ms = (to ? new Date(to).getTime() : Date.now()) - new Date(from).getTime();
  if (ms < 0) return "—";
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m " + (s % 60) + "s";
  const h = Math.floor(m / 60);
  if (h < 48) return h + "h " + (m % 60) + "m";
  return Math.floor(h / 24) + "d " + (h % 24) + "h";
}
export function ago(t) {
  if (!t) return "never";
  const s = Math.floor((Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}
export function timeKyiv(t) {
  if (!t) return "";
  return new Date(t).toLocaleTimeString("en-GB", { timeZone: "Europe/Kyiv", hour12: false });
}

export async function api(path, opts = {}) {
  const r = await fetch(path, { credentials: "same-origin", headers: { "content-type": "application/json" }, ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ("HTTP " + r.status));
  return data;
}

function Login({ onOk }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault();
    try { await api("/api/login", { method: "POST", body: JSON.stringify({ password: pw }) }); onOk(); }
    catch (e) { setErr(e.message); }
  };
  return (
    <div className="h-full flex items-center justify-center">
      <form onSubmit={submit} className="glass p-8 w-[360px] space-y-4">
        <div className="mono text-accent tracking-[0.3em] text-xs">SWARM CONTROL</div>
        <h1 className="text-xl font-semibold">Enter dashboard password</h1>
        <input autoFocus type="password" value={pw} onChange={(e) => setPw(e.target.value)} className="w-full bg-black/40 border border-white/10 rounded-md px-3 py-2 mono outline-none focus:border-accent" />
        {err && <div className="text-sm text-red-400">{err}</div>}
        <button className="w-full bg-accent hover:bg-orange-500 transition rounded-md py-2 font-semibold text-black">Unlock</button>
      </form>
    </div>
  );
}

const MODES = [
  { id: "cards", label: "Cards" },
  { id: "3d", label: "3D Swarm" },
  { id: "matrix", label: "Live Matrix" },
];

export default function App() {
  const [session, setSession] = useState(null);
  const [state, setState] = useState(null);
  const [logs, setLogs] = useState([]);
  const [wsState, setWsState] = useState("connecting");
  const [mode, setMode] = useState(() => localStorage.getItem("swarm.mode") || "cards");
  const [project, setProject] = useState(() => localStorage.getItem("swarm.project") || "all");
  const [selected, setSelected] = useState(null); // { kind: 'agent'|'issue', id }
  const [, tick] = useState(0);
  const wsRef = useRef(null);

  useEffect(() => { api("/api/session").then(setSession).catch(() => setSession({ authRequired: false, authed: true })); }, []);
  useEffect(() => { localStorage.setItem("swarm.mode", mode); }, [mode]);
  useEffect(() => { localStorage.setItem("swarm.project", project); }, [project]);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);

  const loadLogs = useCallback(async (params = "") => {
    try { const d = await api("/api/logs" + params); setLogs(d.logs || []); } catch {}
  }, []);

  useEffect(() => {
    if (!session?.authed) return;
    let closed = false;
    let retry = 0;
    const connect = () => {
      if (closed) return;
      const proto = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(proto + "://" + location.host + "/ws");
      wsRef.current = ws;
      ws.onopen = () => { setWsState("live"); retry = 0; };
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === "state") setState(m.state);
        if (m.type === "logs") setLogs((prev) => {
          const seen = new Set(prev.map((l) => l.runId + ":" + l.seq));
          const add = m.logs.filter((l) => !seen.has(l.runId + ":" + l.seq));
          return [...prev, ...add].slice(-1500);
        });
      };
      ws.onclose = () => {
        if (closed) return;
        setWsState("offline");
        retry = Math.min(retry + 1, 6);
        setTimeout(connect, 500 * 2 ** retry);
      };
      ws.onerror = () => ws.close();
    };
    connect();
    api("/api/state").then(setState).catch(() => {});
    loadLogs();
    const poll = setInterval(() => { if (wsRef.current?.readyState !== 1) api("/api/state").then(setState).catch(() => {}); }, 5000);
    return () => { closed = true; clearInterval(poll); wsRef.current?.close(); };
  }, [session?.authed, loadLogs]);

  const view = useMemo(() => {
    if (!state) return null;
    if (project === "all") return state;
    const issues = state.issues.filter((i) => i.projectId === project);
    const issueIds = new Set(issues.map((i) => i.id));
    const agentIds = new Set(issues.map((i) => i.assigneeAgentId).filter(Boolean));
    const runs = state.runs.filter((r) => r.projectId === project || (agentIds.has(r.agentId) && !r.projectId));
    runs.forEach((r) => agentIds.add(r.agentId));
    const proj = state.projects.find((p) => p.id === project);
    if (proj?.leadAgentId) agentIds.add(proj.leadAgentId);
    // include agents that report to a lead of this project (swarm hierarchy)
    state.agents.forEach((a) => { if (a.reportsTo && agentIds.has(a.reportsTo)) agentIds.add(a.id); });
    if (/multimodal/i.test(proj?.name || "")) state.agents.forEach((a) => { if (/multimodal/i.test(a.name)) agentIds.add(a.id); });
    const agents = state.agents.filter((a) => agentIds.has(a.id));
    return {
      ...state,
      projects: state.projects.filter((p) => p.id === project),
      issues, runs, agents,
      relations: state.relations.filter((r) => issueIds.has(r.issueId) || issueIds.has(r.relatedIssueId)),
      activity: state.activity.filter((a) => a.agentId && agentIds.has(a.agentId)),
      agentIds: [...agentIds],
      kpis: {
        ...state.kpis,
        agents: agents.length,
        running: agents.filter((a) => a.status === "running").length,
        activeRuns: runs.filter((r) => ["running", "queued"].includes(r.status)).length,
        issuesOpen: issues.filter((i) => !["done", "cancelled"].includes(i.status)).length,
        issuesDone: issues.filter((i) => i.status === "done").length,
        runs24h: runs.filter((r) => new Date(r.createdAt).getTime() > Date.now() - 86400000).length,
        tokens: agents.reduce((s, a) => s + a.tokens.input + a.tokens.output, 0),
        costCents: agents.reduce((s, a) => s + a.costCents, 0),
      },
    };
  }, [state, project]);

  if (!session) return null;
  if (!session.authed) return <Login onOk={() => setSession({ ...session, authed: true })} />;

  const k = view?.kpis;
  const modeLabel = !state ? "…" : state.mode === "live" ? "LIVE" : state.mode === "idle" ? "IDLE" : state.mode === "demo" ? "DEMO" : "ERROR";
  const modeColor = state?.mode === "live" ? "#ff5500" : state?.mode === "idle" ? "#3ddc97" : "#f5c542";

  const kpis = k ? [
    ["Agents", k.agents],
    ["Running", k.running],
    ["Active runs", k.activeRuns],
    ["Runs 24h", k.runs24h],
    ["Open issues", k.issuesOpen],
    ["Done", k.issuesDone],
    ["Tokens", fmtNum(k.tokens)],
    ["Cost", fmtCost(k.costCents)],
    ["Approvals", k.pendingApprovals],
  ] : [];

  const props = { state: view, logs, selected, setSelected, loadLogs };

  return (
    <div className="h-full flex flex-col">
      <header className="shrink-0 px-4 lg:px-6 pt-3 pb-2 border-b border-white/5">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-3 mr-2">
            <div className="relative w-8 h-8 rounded-md bg-accent/10 border border-accent/40 flex items-center justify-center">
              <span className="w-2.5 h-2.5 rounded-full bg-accent pulse" />
            </div>
            <div>
              <div className="mono text-[11px] tracking-[0.32em] text-accent leading-none">SWARM</div>
              <div className="text-sm font-semibold leading-tight">{state?.company?.name || "Paperclip"} · Grok CLI</div>
            </div>
          </div>

          <select value={project} onChange={(e) => setProject(e.target.value)} className="glass mono text-xs px-3 py-2 bg-transparent outline-none">
            <option value="all" className="bg-[#0d0f14]">All projects</option>
            {state?.projects?.map((p) => <option key={p.id} value={p.id} className="bg-[#0d0f14]">{p.name}</option>)}
          </select>

          <div className="glass p-1 flex gap-1">
            {MODES.map((m) => (
              <button key={m.id} onClick={() => setMode(m.id)} className={"px-3 py-1.5 rounded-md text-xs mono transition " + (mode === m.id ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>{m.label}</button>
            ))}
          </div>

          <div className="ml-auto flex items-center gap-2 mono text-[11px]">
            <span className="glass px-2.5 py-1.5 flex items-center gap-2" title="Paperclip data mode">
              <span className={"w-2 h-2 rounded-full " + (state?.mode === "live" ? "pulse" : "")} style={{ background: modeColor }} />
              {modeLabel}
            </span>
            <span className="glass px-2.5 py-1.5 flex items-center gap-2" title="WebSocket">
              <span className="w-2 h-2 rounded-full" style={{ background: wsState === "live" ? "#3ddc97" : "#ff3b5c" }} />
              WS {wsState}
            </span>
            {state?.paperclipUrl && <a href={state.paperclipUrl} target="_blank" rel="noreferrer" className="glass px-2.5 py-1.5 text-white/60 hover:text-accent">Paperclip ↗</a>}
          </div>
        </div>
        <div className="mt-2 flex gap-2 overflow-x-auto scroll-thin pb-1">
          {kpis.map(([label, val]) => (
            <div key={label} className="glass px-3 py-1.5 flex items-baseline gap-2 shrink-0">
              <span className="mono text-[10px] uppercase tracking-widest text-white/40">{label}</span>
              <span className="mono text-sm font-bold">{val}</span>
            </div>
          ))}
          {state?.dbError && <div className="glass px-3 py-1.5 mono text-[11px] text-yellow-300">DB: {state.dbError}</div>}
        </div>
      </header>

      <main className="flex-1 min-h-0 relative">
        {!view ? (
          <div className="h-full flex items-center justify-center mono text-white/40">connecting to Paperclip…</div>
        ) : mode === "cards" ? <CardsView {...props} /> : mode === "3d" ? <Swarm3D {...props} /> : <MatrixView {...props} />}
        {selected && view && <Inspector {...props} onClose={() => setSelected(null)} />}
      </main>
    </div>
  );
}

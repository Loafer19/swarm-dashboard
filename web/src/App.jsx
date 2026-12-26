import React, { useEffect, useMemo, useRef, useState, useCallback } from "react";
import CardsView from "./views/CardsView.jsx";
import Swarm3D from "./views/Swarm3D.jsx";
import MatrixView from "./views/MatrixView.jsx";
import TimelineView from "./views/TimelineView.jsx";
import AnalyticsView from "./views/AnalyticsView.jsx";
import Inspector from "./components/Inspector.jsx";
import NewTaskModal from "./components/NewTaskModal.jsx";
import CommandPalette from "./components/CommandPalette.jsx";
import AttentionInbox from "./components/AttentionInbox.jsx";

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
      <form onSubmit={submit} className="glass p-8 w-full max-w-[360px] mx-3 space-y-4">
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
  { id: "3d", label: "Swarm" },
  { id: "matrix", label: "Live Matrix" },
  { id: "timeline", label: "Timeline" },
  { id: "analytics", label: "Analytics" },
];

function initialScene() {
  try {
    const saved = localStorage.getItem("swarm.scene");
    if (saved === "2d" || saved === "3d") return saved;
  } catch {}
  if (typeof window !== "undefined" && window.matchMedia("(max-width: 1024px)").matches) return "2d";
  return "3d";
}

export default function App() {
  const [session, setSession] = useState(null);
  const [state, setState] = useState(null);
  const [logs, setLogs] = useState([]);
  const [wsState, setWsState] = useState("connecting");
  const [mode, setMode] = useState(() => localStorage.getItem("swarm.mode") || "cards");
  const [project, setProject] = useState(() => localStorage.getItem("swarm.project") || "all");
  const [selected, setSelected] = useState(null); // { kind: 'agent'|'issue'|'run', id }
  const [palette, setPalette] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [sceneMode, setSceneMode] = useState(initialScene);
  const [showLabels, setShowLabels] = useState(() => localStorage.getItem("swarm.labels") !== "0");
  const [notifyOn, setNotifyOn] = useState(() => localStorage.getItem("swarm.notify") === "1");
  const [notifyErr, setNotifyErr] = useState("");
  const [, tick] = useState(0);
  const wsRef = useRef(null);
  const seenRef = useRef(null);

  useEffect(() => { api("/api/session").then(setSession).catch(() => setSession({ authRequired: false, authed: true })); }, []);
  useEffect(() => { localStorage.setItem("swarm.mode", mode); }, [mode]);
  useEffect(() => { localStorage.setItem("swarm.project", project); }, [project]);
  useEffect(() => { localStorage.setItem("swarm.scene", sceneMode); }, [sceneMode]);
  useEffect(() => { localStorage.setItem("swarm.labels", showLabels ? "1" : "0"); }, [showLabels]);
  useEffect(() => { localStorage.setItem("swarm.notify", notifyOn ? "1" : "0"); }, [notifyOn]);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const enableNotify = async () => {
    setNotifyErr("");
    if (typeof Notification === "undefined") { setNotifyErr("Notifications are not available"); setNotifyOn(false); return; }
    const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (perm !== "granted") { setNotifyErr("Permission denied"); setNotifyOn(false); return; }
    setNotifyOn(true);
  };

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

  const attention = state?.attention || { approvals: [], failedRuns: [], blockedIssues: [], errorAgents: [], count: 0 };

  useEffect(() => {
    if (!state) return;
    const ids = new Set();
    for (const a of attention.approvals || []) ids.add("approval:" + a.id);
    for (const r of attention.failedRuns || []) ids.add("run:" + r.id);
    if (seenRef.current == null) { seenRef.current = ids; return; }
    if (notifyOn && typeof Notification !== "undefined" && Notification.permission === "granted") {
      let fired = 0;
      for (const id of ids) {
        if (seenRef.current.has(id) || fired >= 3) continue;
        const title = id.startsWith("approval:") ? "Approval pending" : "Run failed";
        let body = id;
        if (id.startsWith("approval:")) {
          const a = attention.approvals.find((x) => "approval:" + x.id === id);
          body = a?.payload?.summary || a?.type || "New approval";
        } else {
          const r = attention.failedRuns.find((x) => "run:" + x.id === id);
          const name = state.agents.find((a) => a.id === r?.agentId)?.name || "Agent";
          body = name + (r?.issueIdentifier ? " · " + r.issueIdentifier : "") + (r?.error ? " — " + r.error : "");
        }
        try { new Notification(title, { body, tag: id }); } catch {}
        fired++;
      }
    }
    seenRef.current = ids;
  }, [state, notifyOn, attention]);

  if (!session) return null;
  if (!session.authed) return <Login onOk={() => setSession({ ...session, authed: true })} />;

  const k = view?.kpis;
  const modeLabel = !state ? "…" : state.mode === "live" ? "LIVE" : state.mode === "idle" ? "IDLE" : state.mode === "demo" ? "DEMO" : "ERROR";
  const modeColor = state?.mode === "live" || state?.mode === "demo" ? "#ff5500" : state?.mode === "idle" ? "#3ddc97" : state?.mode === "error" ? "#ff3b5c" : "#f5c542";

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

  const sceneProps = { sceneMode, setSceneMode, showLabels, setShowLabels };

  return (
    <div className="h-full min-w-0 flex flex-col overflow-hidden">
      <header className="shrink-0 min-w-0 px-3 lg:px-6 pt-3 pb-2 border-b border-white/5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <div className="flex items-center gap-3 mr-1 shrink-0">
            <div className="relative w-8 h-8 rounded-md bg-accent/10 border border-accent/40 flex items-center justify-center">
              <span className={"w-2.5 h-2.5 rounded-full bg-accent " + (state?.mode === "live" || state?.mode === "demo" ? "pulse" : "")} />
            </div>
            <div className="min-w-0">
              <div className="mono text-[11px] tracking-[0.32em] text-accent leading-none">SWARM</div>
              <div className="text-sm font-semibold leading-tight truncate max-w-[40vw] sm:max-w-none">{state?.company?.name || "Paperclip"} · Grok CLI</div>
            </div>
          </div>

          <select value={project} onChange={(e) => setProject(e.target.value)} className="glass mono text-xs px-3 py-2 bg-transparent outline-none max-w-[46vw] sm:max-w-[220px]">
            <option value="all" className="bg-[#0d0f14]">All projects</option>
            {state?.projects?.map((p) => <option key={p.id} value={p.id} className="bg-[#0d0f14]">{p.name}</option>)}
          </select>

          <div className="glass p-1 flex gap-1 max-w-full overflow-x-auto scroll-thin">
            {MODES.map((m) => (
              <button key={m.id} onClick={() => setMode(m.id)} className={"px-2.5 sm:px-3 py-1.5 rounded-md text-xs mono transition whitespace-nowrap " + (mode === m.id ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>{m.label}</button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
            <button onClick={() => setTaskOpen(true)} className="mono text-[11px] px-2.5 py-1.5 rounded-md bg-accent text-black font-bold">+ New Task</button>
            <button onClick={() => setPalette(true)} className="glass mono text-[11px] px-2.5 py-1.5 text-white/70 hover:text-white" title="Command palette">⌘K</button>
            <button onClick={() => setInboxOpen((v) => !v)} className="glass mono text-[11px] px-2.5 py-1.5 flex items-center gap-1.5 text-white/80">
              Inbox
              <span className={"min-w-4 text-center rounded px-1 font-bold " + (attention.count ? "bg-accent text-black" : "bg-white/10 text-white/50")}>{attention.count || 0}</span>
            </button>
            <button
              onClick={() => { if (notifyOn) { setNotifyOn(false); setNotifyErr(""); } else enableNotify(); }}
              title={notifyErr || (notifyOn ? "Browser alerts on" : "Enable browser alerts")}
              className={"glass mono text-[11px] px-2.5 py-1.5 " + (notifyOn ? "text-orange-300 border-accent/40" : "text-white/55")}
            >{notifyOn ? "Alerts on" : "Alerts"}</button>
            <span className="glass px-2.5 py-1.5 flex items-center gap-2 mono text-[11px]" title="Paperclip data mode">
              <span className={"w-2 h-2 rounded-full " + (state?.mode === "live" || state?.mode === "demo" ? "pulse" : "")} style={{ background: modeColor }} />
              {modeLabel}
            </span>
            <span className="glass px-2.5 py-1.5 flex items-center gap-2 mono text-[11px]" title="WebSocket">
              <span className="w-2 h-2 rounded-full" style={{ background: wsState === "live" ? "#3ddc97" : "#ff3b5c" }} />
              WS {wsState}
            </span>
            {state?.paperclipUrl && <a href={state.paperclipUrl} target="_blank" rel="noreferrer" className="glass px-2.5 py-1.5 mono text-[11px] text-white/60 hover:text-accent">Paperclip ↗</a>}
          </div>
        </div>
        {notifyErr && <div className="mt-1 mono text-[10px] text-yellow-300">{notifyErr}</div>}
        <div className="mt-2 flex gap-2 overflow-x-auto scroll-thin pb-1 max-w-full">
          {kpis.map(([label, val]) => (
            <div key={label} className="glass px-3 py-1.5 flex items-baseline gap-2 shrink-0">
              <span className="mono text-[10px] uppercase tracking-widest text-white/40">{label}</span>
              <span className="mono text-sm font-bold">{val}</span>
            </div>
          ))}
          {state?.dbError && <div className="glass px-3 py-1.5 mono text-[11px] text-yellow-300">DB: {state.dbError}</div>}
        </div>
      </header>

      <main className="flex-1 min-h-0 min-w-0 relative overflow-hidden">
        {!view ? (
          <div className="h-full flex items-center justify-center mono text-white/40">connecting to Paperclip…</div>
        ) : mode === "cards" ? <CardsView {...props} />
          : mode === "3d" ? <Swarm3D {...props} {...sceneProps} />
          : mode === "matrix" ? <MatrixView {...props} />
          : mode === "timeline" ? <TimelineView {...props} />
          : <AnalyticsView state={view} />}
        {selected && state && <Inspector state={state} logs={logs} selected={selected} setSelected={setSelected} onClose={() => setSelected(null)} loadLogs={loadLogs} />}
        {inboxOpen && state && <AttentionInbox attention={attention} state={state} onClose={() => setInboxOpen(false)} setSelected={setSelected} loadLogs={loadLogs} />}
      </main>
      {palette && (
        <CommandPalette
          state={state}
          modes={MODES}
          mode={mode}
          sceneMode={sceneMode}
          showLabels={showLabels}
          selected={selected}
          onClose={() => setPalette(false)}
          onNewTask={() => { setPalette(false); setTaskOpen(true); }}
          onMode={(id) => setMode(id)}
          onProject={(id) => setProject(id)}
          onSelect={(sel) => setSelected(sel)}
          onScene={(next) => setSceneMode(next)}
          onLabels={(next) => setShowLabels(next)}
          onInbox={() => setInboxOpen(true)}
        />
      )}
      {taskOpen && state && <NewTaskModal state={state} onClose={() => setTaskOpen(false)} />}
    </div>
  );
}

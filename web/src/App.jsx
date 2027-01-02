import React, { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { Activity, Bell, BellOff, Bot, ChartColumn, Check, ChevronDown, Command, Cpu, Database, DollarSign, ExternalLink, Folder, GanttChart, HelpCircle, Rocket, Hexagon, Inbox, LayoutGrid, ListChecks, LoaderCircle, Plus, Radio, RefreshCw, Server, Settings, Shield, Workflow, Waypoints, Zap } from "lucide-react";
import { PageSubnav } from "./ui/index.js";
import ProjectsView from "./views/ProjectsView.jsx";
import MemoryView from "./views/MemoryView.jsx";
import SwarmView from "./views/SwarmView.jsx";
import AgentsPanel, { requestAddAgent } from "./features/AgentsPanel.jsx";
import AnalyticsView from "./views/AnalyticsView.jsx";
import PlaybooksView from "./views/PlaybooksView.jsx";
import TriggersView from "./views/TriggersView.jsx";
import MissionsPanel from "./features/MissionsPanel.jsx";
import Inspector from "./features/Inspector.jsx";
import NewTaskModal from "./features/NewTaskModal.jsx";
import CommandPalette from "./features/CommandPalette.jsx";
import ShortcutsModal from "./features/ShortcutsModal.jsx";
import OnboardingModal, { GettingStartedCard, onboardingDismissed, setOnboardingDismissed } from "./features/OnboardingModal.jsx";
import AttentionInbox from "./features/AttentionInbox.jsx";
import SettingsDrawer from "./features/SettingsDrawer.jsx";
import SandboxMenu from "./features/SandboxMenu.jsx";
import { api, listWorkers, pollEtag } from "./api.js";
import { listProjectsShared, prefetchProjectOverview, projectIdFromLocation } from "./projectPrefetch.js";
import { pushToast, subscribeToast } from "./toast.js";
import { emitWsMessage, isWsLive, onWsMessage, setWsLive } from "./wsBus.js";
import { noteWsMessage } from "./sync.js";
import { Button, Hint, Input, MenuPopover, Panel, Select, TooltipProvider } from "./ui/index.js";
import { themeStatusColor, useTheme } from "./theme.js";
import { statusToneColor } from "./ui/Badge.jsx";
import ThemeSwitcher from "./features/ThemeSwitcher.jsx";
import NodesPanel from "./features/NodesPanel.jsx";
import { isNodeOnline, WORKERS_POLL_MS } from "./features/workerNodes.js";
import { usePlugins } from "./plugins.js";

export { api };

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
export const statusColor = (s) => statusToneColor(s) || themeStatusColor(s) || STATUS_COLORS[s] || "currentColor";

export function fmtNum(n) {
  n = Number(n || 0);
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}
function fmtCompact(n) {
  n = Number(n || 0);
  const abs = Math.abs(n);
  const unit = abs >= 1e9 ? [1e9, "B"] : abs >= 1e6 ? [1e6, "M"] : abs >= 1e3 ? [1e3, "k"] : null;
  if (!unit) return String(Math.round(n));
  const scaled = abs / unit[0];
  const text = scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1).replace(/\.0$/, "");
  return (n < 0 ? "-" : "") + text + unit[1];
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

function Toasts() {
  const [items, setItems] = useState([]);
  useEffect(() => subscribeToast((msg) => {
    const id = Date.now() + Math.random();
    setItems((xs) => [...xs.slice(-3), { ...msg, id }]);
    setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), 2500);
  }), []);
  if (!items.length) return null;
  return (
    <div className="toast-stack fixed bottom-4 right-4 flex flex-col items-end gap-2 pointer-events-none">
      {items.map((t) => (
        <div key={t.id} className={"toast px-3 py-2 mono text-[11px] inline-flex items-center gap-1.5 " + (t.ok ? "toast-ok" : "toast-err")}>{t.ok && <Check size={14} strokeWidth={1.75} className="shrink-0" />}{t.text}</div>
      ))}
    </div>
  );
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
      <Panel as="form" onSubmit={submit} className="p-8 w-full max-w-[360px] mx-3 space-y-4">
        <div className="mono text-accent tracking-[0.3em] text-xs">SWARM CONTROL</div>
        <h1 className="text-xl font-semibold">Enter dashboard password</h1>
        <Input autoFocus type="password" value={pw} onChange={(e) => setPw(e.target.value)} className="mono" />
        {err && <div className="text-sm text-red-400">{err}</div>}
        <Button type="submit" variant="primary" size="md" className="w-full">Unlock</Button>
      </Panel>
    </div>
  );
}

const AGENTS_SUBVIEWS = [
  { id: "agents", label: "Agents", icon: Bot },
  { id: "roles", label: "Roles", icon: Shield },
];
const PROJECTS_SUBVIEWS = [
  { id: "all", label: "All projects", icon: Folder },
  { id: "overview", label: "Overview", icon: LayoutGrid },
];
const PLAYBOOKS_SUBVIEWS = [
  { id: "dag", label: "Pipelines", icon: Workflow },
  { id: "topology", label: "Topologies", icon: Waypoints },
];
const ANALYTICS_SUBVIEWS = [
  { id: "overview", label: "Overview", icon: ChartColumn },
  { id: "timeline", label: "Timeline", icon: GanttChart },
];
const BASE_MODES = [
  { id: "missions", label: "Missions", icon: Cpu },
  { id: "projects", label: "Projects", icon: Folder },
  { id: "playbooks", label: "Playbooks", icon: Workflow },
  { id: "triggers", label: "Triggers", icon: Zap },
  { id: "agents", label: "Agents", icon: Bot },
  { id: "memory", label: "Memory", icon: Database },
  { id: "nodes", label: "Machines", icon: Server },
  { id: "analytics", label: "Analytics", icon: ChartColumn },
];
const SWARM_MODE = { id: "3d", label: "Swarm", icon: Hexagon };
const KNOWN_MODES = new Set([...BASE_MODES.map((m) => m.id), SWARM_MODE.id]);

function readStored(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function initialScene() {
  try {
    const saved = localStorage.getItem("swarm.scene");
    if (saved === "2d" || saved === "3d") return saved;
  } catch {}
  if (typeof window !== "undefined" && window.matchMedia("(max-width: 1024px)").matches) return "2d";
  return "3d";
}

function readDeepLink() {
  const empty = { mode: null, sub: null, projectId: null, runId: null, editId: null, tab: "dag", missionTab: "overview", missionId: null, selected: null };
  if (typeof window === "undefined") return empty;
  try {
    const sp = new URLSearchParams(window.location.search);
    const viewParam = sp.get("view");
    const subParam = sp.get("sub");
    const projectId = sp.get("project");
    const runId = sp.get("run");
    const editId = sp.get("edit");
    const missionId = sp.get("mission");
    const rawTab = sp.get("tab");
    const missionTab = ["overview", "artifacts", "feed", "blackboard", "telemetry"].includes(rawTab) ? rawTab : "overview";
    const agentId = sp.get("agent");
    const issueId = sp.get("issue");
    const selected = agentId ? { kind: "agent", id: agentId } : issueId ? { kind: "issue", id: issueId } : null;
    // Budgets moved into Settings: old links open the Budgets section there.
    const openBudgets = viewParam === "budgets" || (viewParam === "analytics" && subParam === "budgets");
    let mode = null;
    let sub = subParam || null;
    let tab = "dag";
    if (missionId || viewParam === "missions") mode = "missions";
    else if (viewParam === "triggers") mode = "triggers";
    else if (runId || editId) mode = "playbooks";
    else if (projectId) { mode = "projects"; sub = "overview"; }
    else if (viewParam === "machines") { mode = "nodes"; }
    else if (viewParam === "cards" || viewParam === "agents") { mode = "agents"; sub = subParam === "roles" ? "roles" : "agents"; }
    else if (viewParam === "roles") { mode = "agents"; sub = "roles"; }
    else if (viewParam === "matrix") { mode = "projects"; sub = "overview"; }
    else if (viewParam === "timeline") { mode = "analytics"; sub = "timeline"; }
    else if (viewParam === "budgets") { mode = "analytics"; }
    else if (viewParam === "workspace") { mode = "projects"; sub = "all"; }
    else if (viewParam === "topology") { mode = "playbooks"; tab = "topology"; }
    else if (viewParam && KNOWN_MODES.has(viewParam)) mode = viewParam;
    return { mode, sub, projectId: projectId || null, runId: runId || null, editId: editId || null, tab, missionTab, missionId: missionId || null, selected, openBudgets };
  } catch {
    return empty;
  }
}

function resolveInitialNav(link) {
  const storedMode = readStored("swarm.mode");
  const raw = link.mode || storedMode || "projects";
  let mode = raw;
  let projectsSub = "all";
  let memorySub = "scopes";
  let nodesSub = "nodes";
  let agentsSub = "agents";
  let analyticsSub = "overview";

  if (raw === "machines") { mode = "nodes"; }
  else if (raw === "cards") { mode = "agents"; }
  else if (raw === "matrix") { mode = "projects"; projectsSub = "overview"; }
  else if (raw === "timeline") { mode = "analytics"; analyticsSub = "timeline"; }
  else if (raw === "workspace") { mode = "projects"; projectsSub = "all"; }
  else if (!KNOWN_MODES.has(raw)) { mode = "projects"; }

  if (link.sub) {
    if (mode === "projects" && (link.sub === "overview" || link.sub === "all")) projectsSub = link.sub;
    if (mode === "memory" && link.sub === "roles") { mode = "agents"; agentsSub = "roles"; }
    else if (mode === "memory" && link.sub === "scopes") memorySub = "scopes";
    if (mode === "nodes" && link.sub === "agents") { mode = "agents"; agentsSub = "agents"; }
    else if (mode === "nodes" && link.sub === "nodes") nodesSub = "nodes";
    if (mode === "agents" && link.sub === "roles") agentsSub = "roles";
    if (mode === "analytics" && ["overview", "usage", "timeline"].includes(link.sub)) analyticsSub = link.sub === "usage" ? "overview" : link.sub;
  }
  return { mode, projectsSub, memorySub, nodesSub, agentsSub, analyticsSub, projectId: link.projectId };
}

export default function App() {
  useTheme(); // re-render the tree (and inline status colors) when the theme changes
  const [session, setSession] = useState(null);
  const [sessionError, setSessionError] = useState(false);
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [state, setState] = useState(null);
  const [logs, setLogs] = useState([]);
  const [wsState, setWsState] = useState("connecting");
  const initialLink = useMemo(() => readDeepLink(), []);
  const initialNav = useMemo(() => resolveInitialNav(initialLink), [initialLink]);
  const [mode, setMode] = useState(initialNav.mode);
  const [projectsSub, setProjectsSub] = useState(initialNav.projectsSub);
  const [memorySub, setMemorySub] = useState(initialNav.memorySub || "scopes");
  const [memoryRoleId, setMemoryRoleId] = useState(() => { try { return new URLSearchParams(window.location.search).get("role") || null; } catch { return null; } });
  const [nodesSub, setNodesSub] = useState(initialNav.nodesSub);
  const [agentsSub, setAgentsSub] = useState(initialNav.agentsSub || "agents");
  const [analyticsSub, setAnalyticsSub] = useState(initialNav.analyticsSub);
  const [playbooksSub, setPlaybooksSub] = useState(initialLink.tab === "topology" ? "topology" : "dag");
  const [playbookEdit, setPlaybookEdit] = useState(initialLink.mode === "playbooks" ? (initialLink.editId || null) : null);
  const [triggerEdit, setTriggerEdit] = useState(initialLink.mode === "triggers" ? (initialLink.editId || null) : null);
  const [playbookRunFocus, setPlaybookRunFocus] = useState(initialLink.runId || null);
  const [selectedProjectId, setSelectedProjectId] = useState(initialNav.projectId || null);
  const [storeProjects, setStoreProjects] = useState([]);
  const [missionFocus, setMissionFocus] = useState(() => initialLink.missionId || null);
  const [missionTab, setMissionTab] = useState(() => initialLink.missionTab || "overview");
  const [missionLaunch, setMissionLaunch] = useState(null);
  const initialFollowUpId = useMemo(() => { try { return new URLSearchParams(window.location.search).get("followup") || ""; } catch { return ""; } }, []);
  const [projectCreateRequest, setProjectCreateRequest] = useState(null);
  const [memoryLayer, setMemoryLayer] = useState("all");
  const [memoryFilter, setMemoryFilter] = useState(null);
  useEffect(() => {
    if (mode !== "memory") setMemoryFilter(null);
  }, [mode]);
  useEffect(() => {
    if (!session?.authed) retainedTopology.current = null;
  }, [session?.authed]);
  const retainedTopology = useRef(null);
  const [createMenuOpen, setCreateMenuOpen] = useState(false);
  const [nodeStats, setNodeStats] = useState({ online: null, total: null });
  const [project, setProject] = useState(() => initialLink.projectId || localStorage.getItem("swarm.project") || "all");
  const syncingFromPop = useRef(false);
  const [selected, setSelected] = useState(() => initialLink.selected); // { kind: 'agent'|'issue'|'run', id }
  const [palette, setPalette] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [helpMenuOpen, setHelpMenuOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [activePopoverOpen, setActivePopoverOpen] = useState(false);
  const [activePopoverPos, setActivePopoverPos] = useState({ top: 112, left: 16 });
  const activePillRef = useRef(null);
  useEffect(() => {
    if (!activePopoverOpen) return undefined;
    const place = () => {
      const el = activePillRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - Math.min(360, window.innerWidth - 16) - 8);
      setActivePopoverPos({
        top: Math.round(rect.bottom + 6),
        left: Math.round(Math.max(8, Math.min(rect.left, maxLeft))),
      });
    };
    place();
    const onKey = (e) => { if (e.key === "Escape") setActivePopoverOpen(false); };
    const onClick = (e) => {
      if (activePillRef.current && !activePillRef.current.contains(e.target)) setActivePopoverOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onClick);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onClick);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [activePopoverOpen]);
  const [inboxFilter, setInboxFilter] = useState("all");
  const [sceneMode, setSceneMode] = useState(initialScene);
  const [showLabels, setShowLabels] = useState(() => localStorage.getItem("swarm.labels") !== "0");
  const [notifyOn, setNotifyOn] = useState(() => localStorage.getItem("swarm.notify") === "1");
  const [notifyErr, setNotifyErr] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsFocus, setSettingsFocus] = useState(null);
  useEffect(() => {
    if (initialLink.openBudgets) { setSettingsFocus("budgets"); setSettingsOpen(true); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [heatmap, setHeatmap] = useState(() => localStorage.getItem("swarm.heatmap") === "1");
  const [, tick] = useState(0);
  const mainRef = useRef(null);
  const wsRef = useRef(null);
  const seenRef = useRef(null);
  const subRef = useRef(null);
  const stateRef = useRef(null);
  const overlayRef = useRef({});
  const [plugins, togglePlugin] = usePlugins();
  const modes = useMemo(() => (plugins["swarm-3d"] ? [...BASE_MODES, SWARM_MODE] : BASE_MODES), [plugins]);
  const modesRef = useRef(modes);
  modesRef.current = modes;
  const paletteEnabled = plugins["command-palette"] !== false;
  const paletteEnabledRef = useRef(paletteEnabled);
  paletteEnabledRef.current = paletteEnabled;
  useEffect(() => { if (!paletteEnabled) setPalette(false); }, [paletteEnabled]);

  useEffect(() => {
    const controller = new AbortController();
    let alive = true;
    const timer = setTimeout(() => controller.abort(), 10000);
    (async () => {
      try {
        const r = await fetch("/api/session", { credentials: "same-origin", cache: "no-store", signal: controller.signal });
        if (r.status === 401) {
          if (alive) setSession({ authRequired: true, authed: false });
          return;
        }
        if (!r.ok) throw new Error("HTTP " + r.status);
        const data = await r.json();
        if (!data || typeof data.authed !== "boolean") throw new Error("Invalid session response");
        if (alive) setSession(data);
      } catch {
        if (alive) setSessionError(true);
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => { alive = false; clearTimeout(timer); controller.abort(); };
  }, [sessionAttempt]);
  // Project Overview: start analytics and overview right after the session check,
  // without waiting for the WebSocket state that mounts the Projects view.
  useEffect(() => {
    if (!session?.authed) return;
    prefetchProjectOverview(projectIdFromLocation());
  }, [session?.authed]);
  // First visit: open the onboarding guide unless it was completed on the server or dismissed in this browser.
  useEffect(() => {
    if (!session?.authed || onboardingDismissed()) return;
    let alive = true;
    api("/api/onboarding").then((d) => { if (alive && d && !d.completed) setOnboardingOpen(true); }).catch(() => {});
    return () => { alive = false; };
  }, [session?.authed]);
  useEffect(() => {
    if (!session?.authed) return;
    let alive = true;
    const load = () => {
      listWorkers().then((data) => {
        if (!alive) return;
        const nodes = Array.isArray(data?.nodes) ? data.nodes.filter((n) => n && String(n.id || "").trim()) : [];
        setNodeStats({ online: nodes.filter(isNodeOnline).length, total: nodes.length });
      }).catch(() => {});
    };
    load();
    // Machines change rarely; refresh on sync events, poll only while the socket is down.
    const timer = setInterval(() => { if (!isWsLive()) load(); }, WORKERS_POLL_MS);
    let deb = null;
    const off = onWsMessage((m) => {
      const hit = m?.type === "workers" || m?.type === "sync_reset" || ((m?.type === "sync" || m?.type === "sync_replay") && m.entity === "workers");
      if (!hit || deb) return;
      deb = setTimeout(() => { deb = null; load(); }, 300);
    });
    return () => { alive = false; clearInterval(timer); off(); if (deb) clearTimeout(deb); };
  }, [session?.authed]);
  useEffect(() => { localStorage.setItem("swarm.mode", mode); }, [mode]);
  useEffect(() => {
    if (!session?.authed) return;
    listProjectsShared().then((r) => {
      const list = r.projects || [];
      setStoreProjects(list);
      setProject((cur) => (cur !== "all" && list.length > 0 && !list.some((p) => p.id === cur) ? "all" : cur));
    }).catch(() => {});
  }, [session?.authed]);

  // URL routing sync
  useEffect(() => {
    if (syncingFromPop.current) {
      syncingFromPop.current = false;
      return;
    }
    try {
      const sp = new URLSearchParams();
      sp.set("view", mode);
      if (mode === "projects" && projectsSub && projectsSub !== "all") sp.set("sub", projectsSub);
      if (mode === "agents" && agentsSub === "roles") sp.set("sub", "roles");
      if (mode === "analytics" && analyticsSub && analyticsSub !== "overview") sp.set("sub", analyticsSub);
      const activeProj = mode === "projects" && projectsSub === "overview"
        ? (selectedProjectId || (project !== "all" ? project : null))
        : (project !== "all" ? project : null);
      if (activeProj) sp.set("project", activeProj);
      if (mode === "missions" && missionFocus) {
        sp.set("mission", missionFocus);
        if (missionTab && missionTab !== "overview") sp.set("tab", missionTab);
      }
      if (mode === "playbooks" && playbookEdit) {
        sp.set("edit", playbookEdit);
      }
      if (mode === "triggers" && triggerEdit) {
        sp.set("edit", triggerEdit);
      }
      const nextSearch = "?" + sp.toString();
      if (window.location.search !== nextSearch) {
        window.history.pushState(null, "", window.location.pathname + nextSearch);
      }
    } catch {}
  }, [mode, projectsSub, memorySub, nodesSub, agentsSub, analyticsSub, selectedProjectId, project, missionFocus, missionTab, playbookEdit, triggerEdit]);

  // Browser Back / Forward support
  useEffect(() => {
    const onPop = () => {
      syncingFromPop.current = true;
      const link = readDeepLink();
      const nav = resolveInitialNav(link);
      setMode(nav.mode);
      setProjectsSub(nav.projectsSub);
      setNodesSub(nav.nodesSub);
      setAgentsSub(nav.agentsSub || "agents");
      setMemorySub(nav.memorySub || "scopes");
      setAnalyticsSub(nav.analyticsSub);
      setSelectedProjectId(link.projectId || null);
      setProject(link.projectId || "all");
      setMissionFocus(link.missionId || null);
      setMissionTab(link.missionTab || "overview");
      setPlaybookEdit(link.mode === "playbooks" ? (link.editId || null) : null);
      setTriggerEdit(link.mode === "triggers" ? (link.editId || null) : null);
      setPlaybookRunFocus(link.runId || null);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Reset scroll position when switching section, mission, or mission tab
  useEffect(() => {
    const root = mainRef.current;
    if (!root) return;
    root.scrollTop = 0;
    const scrollers = root.querySelectorAll(".pb-view, .scroll-thin");
    for (const el of scrollers) {
      if (el.scrollTop > 0) el.scrollTop = 0;
    }
  }, [mode, projectsSub, nodesSub, analyticsSub, missionFocus, missionTab]);
  useEffect(() => {
    if (mode === "3d" && !plugins["swarm-3d"]) setMode("projects");
  }, [mode, plugins]);
  useEffect(() => { localStorage.setItem("swarm.project", project); }, [project]);
  useEffect(() => { localStorage.setItem("swarm.scene", sceneMode); }, [sceneMode]);
  useEffect(() => { localStorage.setItem("swarm.labels", showLabels ? "1" : "0"); }, [showLabels]);
  useEffect(() => { localStorage.setItem("swarm.notify", notifyOn ? "1" : "0"); }, [notifyOn]);
  useEffect(() => { localStorage.setItem("swarm.heatmap", heatmap ? "1" : "0"); }, [heatmap]);
  useEffect(() => { stateRef.current = state; }, [state]);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 1000); return () => clearInterval(t); }, []);

  overlayRef.current = { onboardingOpen, palette, shortcutsOpen, taskOpen, settingsOpen, inboxOpen, selected, playbookEdit };
  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (!paletteEnabledRef.current) return;
        e.preventDefault();
        setPalette((v) => !v);
        return;
      }
      if (e.key === "Escape" && !e.defaultPrevented) {
        const o = overlayRef.current;
        if (o.onboardingOpen) { setOnboardingOpen(false); setOnboardingDismissed(); return; }
        if (o.shortcutsOpen) { setShortcutsOpen(false); return; }
        if (o.palette) { setPalette(false); return; }
        if (o.taskOpen) { setTaskOpen(false); return; }
        if (o.settingsOpen) { setSettingsOpen(false); return; }
        if (o.inboxOpen) { setInboxOpen(false); return; }
        if (o.playbookEdit) return;
        if (o.selected) setSelected(null);
        return;
      }
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) return;
      const o = overlayRef.current;
      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (o.palette || o.taskOpen || o.shortcutsOpen) return;
      if (e.key >= "1" && e.key <= "7") {
        const targetMode = modesRef.current[Number(e.key) - 1];
        if (targetMode) { e.preventDefault(); setMode(targetMode.id); }
        return;
      }
      if (e.key === "n" && !e.shiftKey) {
        e.preventDefault();
        setTaskOpen(true);
        return;
      }
      if (e.key === "r" && !e.shiftKey) {
        e.preventDefault();
        api("/api/state?slim=1").then((next) => { setState(next); pushToast({ ok: true, text: "Refreshed" }); }).catch(() => {});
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
    let gotState = false;
    const connect = () => {
      if (closed) return;
      const proto = location.protocol === "https:" ? "wss" : "ws";
      const ws = new WebSocket(proto + "://" + location.host + "/ws");
      wsRef.current = ws;
      ws.onopen = () => {
        setWsState("live");
        setWsLive(true);
        if (retry > 0 || wsRef.everOpened) emitWsMessage({ type: "ws_open", reconnect: true });
        wsRef.everOpened = true;
        retry = 0;
        if (subRef.current) {
          try { ws.send(JSON.stringify({ type: "subscribe", agentId: subRef.current })); } catch {}
        }
      };
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        noteWsMessage(m);
        if (m.type === "state") { gotState = true; setState(m.state); }
        emitWsMessage(m);
        if (m.type === "logs") setLogs((prev) => {
          const seen = new Set(prev.map((l) => l.runId + ":" + l.seq));
          const add = m.logs.filter((l) => !seen.has(l.runId + ":" + l.seq));
          return [...prev, ...add].slice(-1500);
        });
      };
      ws.onclose = () => {
        setWsLive(false);
        if (closed) return;
        setWsState("offline");
        retry = Math.min(retry + 1, 6);
        setTimeout(connect, 500 * 2 ** retry);
      };
      ws.onerror = () => ws.close();
    };
    connect();
    // The socket sends the slim snapshot right after sync_hello. Fetch it over HTTP
    // only if that has not arrived shortly (socket blocked or slow), so the 2+ MB
    // state is not downloaded twice on every page load.
    const initial = setTimeout(() => {
      if (!closed && !gotState) api("/api/state?slim=1").then((s) => { if (!closed && !gotState) setState(s); }).catch(() => {});
    }, 1500);
    void initial;
    let polling = false;
    const poll = setInterval(() => {
      if (closed || polling || wsRef.current?.readyState === 1) return;
      polling = true;
      const etag = stateRef.current ? pollEtag.get(stateRef.current) || null : null;
      const headers = { "content-type": "application/json" };
      if (etag) headers["X-Swarm-State"] = etag;
      api("/api/state?slim=1", { headers, cache: "no-store" }).then((next) => {
        if (closed) return;
        if (next?.notModified) return;
        setState(next);
      }).catch(() => {}).finally(() => { polling = false; });
    }, 5000);
    return () => { closed = true; clearTimeout(initial); clearInterval(poll); wsRef.current?.close(); };
  }, [session?.authed, loadLogs]);

  useEffect(() => {
    let agentId = null;
    if (selected?.kind === "agent") agentId = selected.id;
    else if (selected?.kind === "run") agentId = stateRef.current?.runs?.find((r) => r.id === selected.id)?.agentId || null;
    subRef.current = agentId;
    const ws = wsRef.current;
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: "subscribe", agentId })); } catch {}
    }
  }, [selected?.kind, selected?.id]);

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
      handoffs: (state.handoffs || []).filter((h) => agentIds.has(h.fromAgentId) && agentIds.has(h.toAgentId)),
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
    for (const g of attention.playbookGates || []) ids.add("gate:" + g.id);
    for (const r of attention.failedRuns || []) ids.add("run:" + r.id);
    for (const r of attention.stuckRuns || []) ids.add("stuck:" + r.id);
    if (seenRef.current == null) { seenRef.current = ids; return; }
    if (notifyOn && typeof Notification !== "undefined" && Notification.permission === "granted") {
      let fired = 0;
      for (const id of ids) {
        if (seenRef.current.has(id) || fired >= 3) continue;
        const title = id.startsWith("approval:") ? "Approval pending" : id.startsWith("gate:") ? "Playbook gate waiting" : id.startsWith("stuck:") ? "Run stuck" : "Run failed";
        let body = id;
        if (id.startsWith("approval:")) {
          const a = attention.approvals.find((x) => "approval:" + x.id === id);
          body = a?.payload?.summary || a?.type || "New approval";
        } else if (id.startsWith("gate:")) {
          const g = (attention.playbookGates || []).find((x) => "gate:" + x.id === id);
          body = (g?.playbookName || "Playbook") + (g?.stepLabel ? " · " + g.stepLabel : "") + " is waiting for your approval";
        } else if (id.startsWith("stuck:")) {
          const r = (attention.stuckRuns || []).find((x) => "stuck:" + x.id === id);
          const name = state.agents.find((a) => a.id === r?.agentId)?.name || "Agent";
          body = name + (r?.issueIdentifier ? " · " + r.issueIdentifier : "") + (r?.stuckMinutes ? " · silent " + r.stuckMinutes + "m" : "");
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

  if (!session) return (
    <div className="h-full flex items-center justify-center">
      {sessionError ? (
        <Panel className="p-8 w-full max-w-[360px] mx-3 space-y-4" role="alert">
          <div className="mono text-accent tracking-[0.3em] text-xs">SWARM CONTROL</div>
          <h1 className="text-xl font-semibold">Server unreachable</h1>
          <Button variant="primary" size="md" className="w-full" onClick={() => { setSessionError(false); setSessionAttempt((n) => n + 1); }}>
            <RefreshCw size={14} strokeWidth={1.75} /> Retry
          </Button>
        </Panel>
      ) : (
        <div role="status" className="flex items-center gap-2 mono text-xs text-white/60">
          <LoaderCircle size={16} strokeWidth={1.75} className="animate-spin motion-reduce:animate-none" /> Loading…
        </div>
      )}
    </div>
  );
  if (!session.authed) return <Login onOk={() => setSession({ ...session, authed: true })} />;

  const k = view?.kpis;
  const modeLabel = !state ? "…" : state.mode === "live" ? "LIVE" : state.mode === "idle" ? "IDLE" : state.mode === "demo" ? "DEMO" : "ERROR";
  const dataHint = !state?.adapter || state.adapter.id === "paperclip" ? "Paperclip data mode" : state.adapter.label;
  const modeColor = state?.mode === "live" || state?.mode === "demo" ? "#ff5500" : state?.mode === "idle" ? "#3ddc97" : state?.mode === "error" ? "#ff3b5c" : "#f5c542";

  const approvalsN = (attention.approvals || []).length;
  const gatesN = (attention.playbookGates || []).length;
  const attentionN = approvalsN + gatesN;
  const failedN = (attention.failedRuns || []).length;
  const stuckN = (attention.stuckRuns || []).length;
  const workingN = k ? (view?.agents || []).filter((a) => a.status === "running").length : 0;
  const activeRunsList = (view?.runs || []).filter((r) => ["running", "queued", "starting", "stuck"].includes(r.status));
  const todayCents = Number(state?.analytics?.todayCostCents ?? 0);
  const tokens24h = Number(state?.analytics?.tokens24h || 0);
  const dailyBudget = state?.analytics?.dailyBudgetUsd ?? state?.dailyBudgetUsd;
  const budgetSet = dailyBudget != null && Number(dailyBudget) > 0;
  const spendPct = budgetSet ? (todayCents / (Number(dailyBudget) * 100)) * 100 : 0;
  const showSpend = todayCents >= 0.5;
  const nodesOnlineLabel = nodeStats.total == null ? "—" : nodeStats.online + " / " + nodeStats.total;
  const openInbox = (filter = "all") => { setSettingsOpen(false); setInboxFilter(typeof filter === "string" ? filter : "all"); setInboxOpen(true); };
  const goMode = (id, sub) => {
    if (id === "machines") { setNodesSub(sub || "nodes"); setMode("nodes"); return; }
    if (id === "cards" || id === "agents") { setAgentsSub(sub === "roles" ? "roles" : "agents"); setMode("agents"); return; }
    if (id === "roles") { setAgentsSub("roles"); setMode("agents"); return; }
    if (id === "timeline") { setAnalyticsSub("timeline"); setMode("analytics"); return; }
    if (id === "budgets" || (id === "analytics" && sub === "budgets")) { openSettings("budgets"); return; }
    if (id === "matrix" || id === "workspace") { setProjectsSub(id === "matrix" ? "overview" : "all"); setMode("projects"); return; }
    if (sub) {
      if (id === "projects") setProjectsSub(sub);
      if (id === "nodes" && sub === "agents") { setAgentsSub("agents"); setMode("agents"); return; }
      if (id === "nodes") setNodesSub(sub);
      if (id === "memory" && sub === "roles") { setAgentsSub("roles"); setMode("agents"); return; }
      if (id === "analytics") setAnalyticsSub(sub);
      if (id === "memory") setMemoryLayer(sub);
    }
    setMode(id);
  };
  const openGlobalMemory = (layer = "all") => {
    setMemoryLayer(layer || "all");
    setMode("memory");
  };
  const openTopologyMemory = (target) => {
    let next = target;
    if (target.projectBound) {
      const active = storeProjects.find((pr) => pr.id === project);
      if (active?.memoryScopeId) next = { scopeId: active.memoryScopeId, layer: "project" };
    }
    setMemorySub("scopes");
    setMemoryLayer(next.layer || "all");
    setMemoryFilter(next);
    setMode("memory");
  };
  const openNewProject = () => {
    setMode("projects");
    setProjectsSub("all");
    setProjectCreateRequest({ nonce: Date.now() });
  };
  const openMission = (id, tab = "overview") => {
    setSelected(null);
    setMissionFocus(id ? String(id) : null);
    setMissionTab(tab || "overview");
    setMode("missions");
  };
  const launchNewMission = (extra = {}) => {
    const activeProjId = extra.projectIds?.length
      ? extra.projectIds[0]
      : (project !== "all" ? project : (mode === "projects" && projectsSub === "overview" ? selectedProjectId : null));
    const proj = activeProjId ? storeProjects.find((p) => p.id === activeProjId) : null;
    setMissionLaunch({
      projectIds: extra.projectIds || (proj ? [proj.id] : []),
      repoPath: extra.repoPath || proj?.repos?.[0]?.path || "",
      topologyId: extra.topologyId || proj?.defaultTopologyId || "",
      projectScopeId: extra.projectScopeId || proj?.memoryScopeId || "",
      nonce: Date.now(),
    });
    setMode("missions");
  };
  const handleTopProjectChange = (nextId) => {
    setProject(nextId);
    if (nextId !== "all") setSelectedProjectId(nextId);
  };

  const props = { state: view, logs, selected, setSelected, loadLogs };

  const sceneProps = { sceneMode, setSceneMode, showLabels, setShowLabels, heatmap, setHeatmap };

  const companyTitle = state?.company?.name || "";
  const openSettings = (focus = null) => { setInboxOpen(false); setSettingsFocus(typeof focus === "string" ? focus : null); setSettingsOpen(true); };
  const toggleInbox = () => { setSettingsOpen(false); setInboxFilter("all"); setInboxOpen((v) => !v); };
  const projectOptions = [
    { value: "all", label: "All projects" },
    ...storeProjects.map((p) => ({ value: p.id, label: p.name })),
  ];
  if (project !== "all" && !projectOptions.some((o) => o.value === project)) {
    projectOptions.push({ value: project, label: project });
  }
  const alertTitle = notifyErr || (notifyOn ? "Browser alerts on" : "Enable browser alerts");
  const toggleNotify = () => { if (notifyOn) { setNotifyOn(false); setNotifyErr(""); } else enableNotify(); };

  return (
    <TooltipProvider>
    <div className="h-full min-w-0 flex flex-col overflow-hidden relative">
      <header className="app-header relative shrink-0 min-w-0 px-3 lg:px-5 pt-2.5 pb-2 border-b border-white/[0.06] bg-[#07080b]/95">
        <div className="flex items-center gap-2 min-w-0 select-none">
          <div className="flex items-center gap-2.5 shrink-0 min-w-0">
            <div className="relative w-8 h-8 rounded-md bg-accent/10 border border-accent/40 flex items-center justify-center shrink-0">
              <span className={"w-2.5 h-2.5 rounded-full bg-accent " + (state?.mode === "live" || state?.mode === "demo" ? "pulse" : "")} />
            </div>
            <div className="min-w-0 flex items-center gap-2">
              <div className="min-w-0">
                <div className="mono text-[11px] tracking-[0.28em] text-accent leading-none">SWARM</div>
                {companyTitle && companyTitle !== "Local Runner" && (
                  <Hint content={companyTitle} side="bottom">
                    <div className="hidden sm:block text-[13px] font-semibold leading-tight truncate max-w-[180px] lg:max-w-[240px]">{companyTitle}</div>
                  </Hint>
                )}
              </div>
              {wsState !== "live" && (
                <Hint content={"WebSocket " + wsState + " — auto-reconnecting"} side="bottom">
                  <span className="ws-offline-pill" role="status">
                    <Radio size={12} strokeWidth={1.75} className="shrink-0" />
                    {wsState}
                  </span>
                </Hint>
              )}
            </div>
          </div>

          <div className="header-actions ml-auto flex items-center justify-end gap-1.5 min-w-0 flex-wrap">
            {(state?.mode === "demo" || state?.demo) && <SandboxMenu />}
            <MenuPopover
              open={createMenuOpen}
              onOpenChange={setCreateMenuOpen}
              align="end"
              trigger={
                <Button variant="primary" size="md" data-action="global-create">
                  <Plus size={14} strokeWidth={1.75} />
                  <span className="hidden sm:inline">Create</span>
                  <ChevronDown size={12} strokeWidth={1.75} className="hidden sm:inline opacity-80" />
                </Button>
              }
            >
              <div className="p-1.5 min-w-[210px] space-y-0.5" role="menu" aria-label="Create menu">
                <button
                  type="button"
                  role="menuitem"
                  data-create-item="mission"
                  onClick={() => { setCreateMenuOpen(false); launchNewMission(); }}
                  className="create-menu-item"
                >
                  <Cpu size={14} className="text-accent shrink-0" />
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold">New Mission</div>
                    <div className="mono text-[10px] text-white/45">Supervisor + parallel workers</div>
                  </div>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-create-item="project"
                  onClick={() => { setCreateMenuOpen(false); openNewProject(); }}
                  className="create-menu-item"
                >
                  <Folder size={14} className="text-white/70 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold">New Project</div>
                    <div className="mono text-[10px] text-white/45">Repos, memory &amp; environments</div>
                  </div>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-create-item="task"
                  onClick={() => { setCreateMenuOpen(false); setTaskOpen(true); }}
                  className="create-menu-item"
                >
                  <ListChecks size={14} className="text-white/70 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold">New Task</div>
                    <div className="mono text-[10px] text-white/45">Single agent assignment</div>
                  </div>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-create-item="playbook"
                  onClick={() => { setCreateMenuOpen(false); setMode("playbooks"); }}
                  className="create-menu-item"
                >
                  <Workflow size={14} className="text-white/70 shrink-0" />
                  <div className="min-w-0">
                    <div className="text-[12px] font-semibold">Playbook / Topology</div>
                    <div className="mono text-[10px] text-white/45">Run DAG or edit topology</div>
                  </div>
                </button>
              </div>
            </MenuPopover>
            {paletteEnabled && <Hint content="Command palette (Ctrl+K or ⌘K)">
              <button type="button" onClick={() => setPalette(true)} className="inline-flex h-control px-2 glass mono text-[11px] text-white/70 hover:text-white" aria-label="Command palette"><Command size={14} strokeWidth={1.75} />K</button>
            </Hint>}
            <div className="inline-flex items-center gap-1.5">
              <span className="hidden sm:inline-flex"><ThemeSwitcher /></span>
              <MenuPopover
                open={helpMenuOpen}
                onOpenChange={setHelpMenuOpen}
                trigger={
                  <button type="button" className={"inline-flex h-control h-control-icon glass hover:text-white " + (shortcutsOpen || helpMenuOpen ? "text-orange-300 border-accent/40" : "text-white/70")} aria-label="Help" aria-expanded={helpMenuOpen} data-action="help-menu"><HelpCircle size={16} strokeWidth={1.75} /></button>
                }
              >
                <div role="menu" className="create-menu" data-help-menu="1">
                  <button type="button" role="menuitem" className="create-menu-item" data-help-item="getting-started" onClick={() => { setHelpMenuOpen(false); setOnboardingOpen(true); }}>
                    <Rocket size={14} className="text-white/70 shrink-0" />
                    <div className="min-w-0"><div className="text-[12px] font-semibold">Getting started</div><div className="mono text-[10px] text-white/45">How Swarm works, in 4 steps</div></div>
                  </button>
                  <button type="button" role="menuitem" className="create-menu-item" data-help-item="shortcuts" onClick={() => { setHelpMenuOpen(false); setShortcutsOpen(true); }}>
                    <HelpCircle size={14} className="text-white/70 shrink-0" />
                    <div className="min-w-0"><div className="text-[12px] font-semibold">Keyboard shortcuts</div><div className="mono text-[10px] text-white/45">Press ?</div></div>
                  </button>
                </div>
              </MenuPopover>
            </div>
            <Hint content="Settings & alerts">
              <button type="button" onClick={() => openSettings()} className={"inline-flex h-control h-control-icon glass hover:text-white " + (settingsOpen ? "text-orange-300 border-accent/40" : "text-white/70")} aria-label="Settings" aria-expanded={settingsOpen}><Settings size={16} strokeWidth={1.75} /></button>
            </Hint>
            <Hint content="Attention inbox (approvals, gates, failed & stuck)">
              <button type="button" onClick={toggleInbox} className={"inline-flex h-control glass mono text-[11px] hover:text-white " + (inboxOpen ? "text-white border-accent/40" : "text-white/80")} aria-label="Attention inbox" aria-expanded={inboxOpen}>
                <Inbox size={14} strokeWidth={1.75} />
                <span className="hidden sm:inline">Inbox</span>
                <span className={"min-w-4 text-center rounded px-1 font-bold " + (attention.count ? "bg-accent text-black" : "bg-white/10 text-white/50")}>{attention.count || 0}</span>
              </button>
            </Hint>
          </div>
        </div>

        <div className="mt-2 flex flex-col gap-1.5 min-w-0 select-none sm:flex-row sm:items-center">
          <div className="nav-row flex items-center gap-2 min-w-0 overflow-x-auto scroll-thin">
            <div className="view-tabs hidden sm:flex glass p-0.5 gap-0.5 shrink-0" role="tablist" aria-label="Views">
              {modes.map((m) => {
                const Icon = m.icon;
                return (
                  <button key={m.id} type="button" role="tab" aria-selected={mode === m.id} onClick={() => setMode(m.id)} className={"inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[4px] text-[11px] mono whitespace-nowrap " + (mode === m.id ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>
                    <Icon size={14} strokeWidth={1.75} className="shrink-0" />
                    {m.label}
                  </button>
                );
              })}
            </div>
          </div>
          {state?.paperclipUrl && (
            <div className="ml-auto hidden sm:flex items-center gap-1.5 shrink-0">
              <a href={state.paperclipUrl} target="_blank" rel="noreferrer" className="inline-flex h-control glass mono text-[11px] text-white/60 hover:text-accent"><ExternalLink size={14} strokeWidth={1.75} /> Paperclip</a>
            </div>
          )}
        </div>
        <div className="status-strip mt-1.5 flex items-center gap-1.5 min-w-0 overflow-x-auto scroll-thin" aria-label="System status">
          <div className="active-runs-anchor" ref={activePillRef}>
            <Hint content={k ? k.activeRuns + " active runs · " + workingN + " agents working — view active runs" : "View active runs"} side="bottom">
              <button
                type="button"
                onClick={() => setActivePopoverOpen((v) => !v)}
                aria-expanded={activePopoverOpen}
                aria-haspopup="dialog"
                className={"status-pill mono" + (k && k.activeRuns > 0 ? " is-active" : "")}
                data-status-pill="active"
              >
                <span className={"w-1.5 h-1.5 rounded-full shrink-0 " + (k && k.activeRuns > 0 ? "bg-accent pulse" : "bg-white/30")} />
                <span>{k && k.activeRuns > 0 ? k.activeRuns + " active" + (workingN ? " · " + workingN + " working" : "") : "Idle"}</span>
              </button>
            </Hint>
            {activePopoverOpen && (
              <div className="active-runs-popover glass" role="dialog" aria-label="Active runs" data-active-runs-popover="1" style={{ top: activePopoverPos.top, left: activePopoverPos.left }}>
                <div className="active-runs-head mono">
                  <span>Active runs ({activeRunsList.length})</span>
                  <button type="button" className="active-runs-link" onClick={() => { setActivePopoverOpen(false); setMode("missions"); }}>Missions</button>
                </div>
                {activeRunsList.length === 0 ? (
                  <div className="active-runs-empty mono" role="status">No active runs right now.</div>
                ) : (
                  <ul className="active-runs-list scroll-thin">
                    {activeRunsList.map((r) => {
                      const ag = (view?.agents || []).find((a) => a.id === r.agentId);
                      return (
                        <li key={r.id}>
                          <button
                            type="button"
                            className="active-runs-row"
                            data-active-run-item={r.id}
                            onClick={() => {
                              setActivePopoverOpen(false);
                              setSelected({ kind: "run", id: r.id, tab: "console" });
                            }}
                          >
                            <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-accent pulse" />
                            <span className="min-w-0 flex-1">
                              <span className="active-runs-title truncate">{ag?.name || r.agentId || "Agent"}</span>
                              <span className="active-runs-sub mono truncate">{r.issueIdentifier ? r.issueIdentifier + " · " : ""}{r.issueTitle || r.id}</span>
                            </span>
                            <span className="active-runs-dur mono shrink-0">{fmtDur(r.startedAt || r.createdAt)}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
          {attentionN > 0 && (
            <Hint content={approvalsN + " approvals · " + gatesN + " playbook gates — open Inbox"} side="bottom">
              <button type="button" onClick={() => openInbox("attention")} className="status-pill is-warn mono" data-status-pill="attention">
                <span>Attention</span>
                <strong>{attentionN}</strong>
              </button>
            </Hint>
          )}
          {(failedN + stuckN) > 0 && (
            <Hint content={failedN + " failed · " + stuckN + " stuck — open Inbox"} side="bottom">
              <button type="button" onClick={() => openInbox("failed")} className="status-pill is-bad mono" data-status-pill="failed">
                <span>Failed / Stuck</span>
                <strong>{failedN} / {stuckN}</strong>
              </button>
            </Hint>
          )}
          <Hint content={tokens24h.toLocaleString("en-US") + " tokens in the last 24h — open Analytics"} side="bottom">
            <button type="button" onClick={() => setMode("analytics")} className="status-pill mono" data-status-pill="tokens">
              <span className="status-pill-k">24h</span>
              <strong>{state ? fmtCompact(tokens24h) : "—"} tok</strong>
            </button>
          </Hint>
          <Hint content={(nodeStats.total == null ? "Worker machines" : nodeStats.online + " of " + nodeStats.total + " machines online") + " — open Machines"} side="bottom">
            <button type="button" onClick={() => setMode("nodes")} className={"status-pill mono" + (nodeStats.total != null && nodeStats.online < nodeStats.total ? " is-warn" : "")} data-status-pill="machines">
              <span className="status-pill-k">Machines</span>
              <strong>{nodesOnlineLabel}</strong>
            </button>
          </Hint>
          {showSpend && (
            <Hint content={"Spend today" + (budgetSet ? " of $" + Number(dailyBudget).toFixed(2) + " daily budget" : "") + " — open Budgets"} side="bottom">
              <button type="button" onClick={() => openSettings("budgets")} className={"status-pill mono" + (budgetSet && spendPct >= 100 ? " is-bad" : "")} data-status-pill="spend">
                <span className="status-pill-k">Today</span>
                <strong>{fmtCost(todayCents)}{budgetSet ? " / $" + Number(dailyBudget).toFixed(Number(dailyBudget) % 1 ? 2 : 0) : ""}</strong>
              </button>
            </Hint>
          )}
          {state?.dbError && <div className="status-pill is-warn mono truncate" title={state.dbError}>DB: {state.dbError}</div>}
        </div>
      </header>

      <main ref={mainRef} className={"flex-1 min-h-0 min-w-0 relative overflow-hidden " + (selected ? "has-inspector " : "") + ((inboxOpen || settingsOpen) ? "has-side" : "") + (mode === "3d" && plugins["scrubber-24h"] ? " has-scrubber" : "")}>
        {!view ? (
          <div className="h-full flex items-center justify-center mono text-white/40">connecting…</div>
        ) : mode === "projects" ? (
          <ProjectsView
            subnav={<PageSubnav label="Projects view" items={PROJECTS_SUBVIEWS.map((v) => (v.id === "all" && storeProjects.length > 0 ? { ...v, count: storeProjects.length } : v))} value={projectsSub} onChange={setProjectsSub} />}
            state={view}
            subView={projectsSub}
            onSubView={setProjectsSub}
            selectedProjectId={selectedProjectId}
            onSelectProject={setSelectedProjectId}
            onOpenMission={openMission}
            onLaunchMission={(req) => launchNewMission(req)}
            onOpenTopology={() => { setPlaybooksSub("topology"); setMode("playbooks"); }}
            onOpenGlobalMemory={openGlobalMemory}
            onProjectsChanged={setStoreProjects}
            createRequest={projectCreateRequest}
            container={mainRef.current}
            gettingStarted={(
              <GettingStartedCard
                onOpen={() => setOnboardingOpen(true)}
                onGo={(c) => {
                  if (c.view === "projects") setProjectCreateRequest({ nonce: Date.now() });
                  else if (c.view === "missions") launchNewMission();
                  else if (c.view === "triggers") { setMode("triggers"); setTriggerEdit("new"); }
                  else if (c.view === "nodes") setMode("nodes");
                  else if (c.view === "telegram") openSettings("telegram");
                  else if (c.view === "settings") openSettings("backup");
                }}
              />
            )}
          />
        ) : mode === "missions" ? (
          <div className="pb-view scroll-thin" data-view="missions">
            <div className="pb-view-inner">
              <MissionsPanel
                state={state}
                container={mainRef.current}
                projects={storeProjects}
                projectFilter={project}
                onProjectFilterChange={handleTopProjectChange}
                initialMissionId={missionFocus}
                onSelectMission={(id) => { setMissionFocus(id || null); if (!id) setMissionTab("overview"); }}
                initialTab={missionTab}
                onTabChange={setMissionTab}
                launchRequest={missionLaunch} initialFollowUpId={initialFollowUpId}
                onOpenProject={(pid) => { setSelectedProjectId(pid); setProjectsSub("overview"); setMode("projects"); }}
              />
            </div>
          </div>
        ) : mode === "memory" ? <MemoryView sub={memorySub} initialLayer={memoryLayer} initialMemoryFilter={memoryFilter} initialRoleId={memoryRoleId} container={mainRef.current} />
        : mode === "3d" ? <SwarmView {...props} {...sceneProps} plugins={plugins} />
          : mode === "playbooks" ? <PlaybooksView subnav={<PageSubnav label="Playbooks view" items={PLAYBOOKS_SUBVIEWS} value={playbooksSub} onChange={setPlaybooksSub} />} onOpenMemory={openTopologyMemory} retainedTopology={retainedTopology} state={state} container={mainRef.current} initialRunId={playbookRunFocus} initialTab={initialLink.tab} tab={playbooksSub} onTabChange={setPlaybooksSub} editId={playbookEdit} onEditChange={setPlaybookEdit} onLaunchMission={(topologyId) => { setMissionLaunch({ topologyId, nonce: Date.now() }); setMode("missions"); }} />
          : mode === "triggers" ? <TriggersView editId={triggerEdit} onEditChange={setTriggerEdit} onOpenMission={(mid) => { setMissionFocus(mid); setMissionTab("overview"); setMode("missions"); }} onOpenPipelineRun={(rid) => { setPlaybookRunFocus(rid); setPlaybookEdit(null); setMode("playbooks"); }} />
          : mode === "agents" && agentsSub === "roles" ? <MemoryView subnav={<PageSubnav label="Agents view" items={AGENTS_SUBVIEWS.map((v) => (v.id === "agents" && state?.agents?.length ? { ...v, count: state.agents.length } : v))} value={agentsSub} onChange={setAgentsSub} />} sub="roles" initialRoleId={memoryRoleId} container={mainRef.current} onAddAgent={() => { requestAddAgent(); setAgentsSub("agents"); }} />
          : mode === "agents" ? <AgentsPanel subnav={<PageSubnav label="Agents view" items={AGENTS_SUBVIEWS.map((v) => (v.id === "agents" && state?.agents?.length ? { ...v, count: state.agents.length } : v))} value={agentsSub} onChange={setAgentsSub} />} state={state} setSelected={setSelected} container={mainRef.current} />
          : mode === "nodes" ? <NodesPanel state={state} />
          : <AnalyticsView subnav={<PageSubnav label="Analytics view" items={ANALYTICS_SUBVIEWS} value={analyticsSub} onChange={setAnalyticsSub} />} state={view} subView={analyticsSub} setSelected={setSelected} loadLogs={loadLogs} onOpenAgents={() => { setAgentsSub("agents"); setMode("agents"); }} />}
        {selected && state && <Inspector state={state} logs={logs} selected={selected} setSelected={setSelected} onClose={() => setSelected(null)} loadLogs={loadLogs} onOpenAnalytics={() => { setMode("analytics"); setSelected(null); }} />}
        {inboxOpen && state && <AttentionInbox attention={attention} state={state} filter={inboxFilter} onFilterChange={setInboxFilter} onClose={() => setInboxOpen(false)} setSelected={setSelected} loadLogs={loadLogs} container={mainRef.current} />}
        {settingsOpen && <SettingsDrawer onClose={() => setSettingsOpen(false)} container={mainRef.current} plugins={plugins} onTogglePlugin={togglePlugin} focus={settingsFocus} notifyOn={notifyOn} notifyErr={notifyErr} onToggleNotify={toggleNotify} onOpenAgents={() => { setAgentsSub("agents"); setMode("agents"); }} todayCents={todayCents} />}
      </main>
      <nav className="mobile-bottom-nav sm:hidden" aria-label="Mobile navigation" data-mobile-nav="1">
        {modes.map((m) => {
          const Icon = m.icon;
          const active = mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              onClick={() => setMode(m.id)}
              aria-current={active ? "page" : undefined}
              data-mobile-tab={m.id}
              className={"mobile-nav-btn" + (active ? " on" : "")}
            >
              <Icon size={16} strokeWidth={1.75} className="shrink-0" />
              <span>{m.label}</span>
            </button>
          );
        })}
      </nav>
      {palette && paletteEnabled && (
        <CommandPalette
          state={state}
          modes={modes}
          mode={mode}
          projects={storeProjects}
          onOpenProject={(pid) => { setSelectedProjectId(pid); setProjectsSub("overview"); setMode("projects"); }}
          onOpenMission={(mid) => openMission(mid)}
          onNewMission={() => { setPalette(false); launchNewMission(); }}
          onNewProject={() => { setPalette(false); openNewProject(); }}
          sceneMode={sceneMode}
          showLabels={showLabels}
          selected={selected}
          onClose={() => setPalette(false)}
          onNewTask={() => { setPalette(false); setTaskOpen(true); }}
          onMode={goMode}
          onProject={(id) => handleTopProjectChange(id)}
          onSelect={(sel) => setSelected(sel)}
          onScene={(next) => setSceneMode(next)}
          heatmap={heatmap}
          onLabels={(next) => setShowLabels(next)}
          onInbox={() => { setSettingsOpen(false); setInboxOpen(true); }}
          onSettings={(focus) => openSettings(focus)}
          plugins={plugins}
          onHeatmap={(next) => setHeatmap(next)}
        />
      )}
      {taskOpen && state && <NewTaskModal state={state} onClose={() => setTaskOpen(false)} />}
      {onboardingOpen && (
        <OnboardingModal
          onClose={() => setOnboardingOpen(false)}
          onPick={(kind) => {
            setOnboardingOpen(false);
            if (kind === "mission") launchNewMission();
            else if (kind === "playbook") { setMode("playbooks"); setPlaybookEdit("new"); }
            else if (kind === "trigger") { setMode("triggers"); setTriggerEdit("new"); }
          }}
          onPasteToken={() => { setOnboardingOpen(false); openSettings("telegram"); }}
          onChecklistGo={(c) => {
            setOnboardingOpen(false);
            if (c.view === "projects") { setMode("projects"); setProjectsSub("all"); }
            else if (c.view === "missions") setMode("missions");
            else if (c.view === "triggers") setMode("triggers");
            else if (c.view === "nodes") setMode("nodes");
            else if (c.view === "telegram") openSettings("telegram");
            else if (c.view === "settings") openSettings("backup");
          }}
        />
      )}
      {shortcutsOpen && <ShortcutsModal onClose={() => setShortcutsOpen(false)} modes={modes} />}
      <Toasts />
    </div>
    </TooltipProvider>
  );
}

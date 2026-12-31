import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ChartColumn } from "lucide-react";
import { api, fmtCost, fmtNum, timeKyiv } from "../App.jsx";
import { MISSIONS_LIST_PATH } from "../api.js";
import { isWsLive, onWsMessage } from "../wsBus.js";
import { Button, Input, PageHeader } from "../ui/index.js";
import TimelineView from "./TimelineView.jsx";
import QualityPanel from "./QualityPanel.jsx";
import { LoadError } from "../ui/LoadError.jsx";

// Tokens per mission / project over the last 24h, matched by worker run ids.
export function buildMissionBreakdown(runs, missions, projects) {
  const since = Date.now() - 86400000;
  const runMission = new Map();
  for (const m of missions || []) {
    for (const w of m.workers || []) if (w.runId) runMission.set(String(w.runId), m);
    if (m.supervisorRunId) runMission.set(String(m.supervisorRunId), m);
    if (m.supervisorRun?.id) runMission.set(String(m.supervisorRun.id), m);
  }
  const projectName = new Map((projects || []).map((p) => [p.id, p.name]));
  const byProject = new Map();
  const byMission = new Map();
  let total = 0;
  let fresh24 = 0;
  let cached24 = 0;
  let runs24 = 0;
  const cliCount = new Map();
  const bump = (map, key, name, fresh, cached) => {
    const row = map.get(key) || { key, name, tokens: 0, freshTokens: 0, cachedTokens: 0, costCents: 0, runs: 0 };
    row.tokens += fresh + cached;
    row.freshTokens += fresh;
    row.cachedTokens += cached;
    row.runs += 1;
    map.set(key, row);
  };
  for (const r of runs || []) {
    const at = new Date(r.finishedAt || r.lastOutputAt || r.startedAt || r.createdAt || 0).getTime();
    if (!Number.isFinite(at) || at < since) continue;
    const fresh = Number(r.inputTokens || 0) + Number(r.outputTokens || 0);
    const cached = Number(r.cachedInputTokens || 0);
    runs24 += 1;
    fresh24 += fresh;
    cached24 += cached;
    total += fresh + cached;
    if (r.cli) cliCount.set(r.cli, (cliCount.get(r.cli) || 0) + 1);
    const m = runMission.get(String(r.id));
    if (!m) {
      bump(byMission, "none", "Outside missions (tasks, playbooks)", fresh, cached);
      bump(byProject, "none", "No project", fresh, cached);
      continue;
    }
    bump(byMission, m.id, m.title || m.id, fresh, cached);
    const pids = Array.isArray(m.projectIds) && m.projectIds.length ? m.projectIds : (m.projectId ? [m.projectId] : []);
    if (!pids.length) bump(byProject, "none", "No project", fresh, cached);
    // A multi-project mission counts toward each of its projects.
    for (const pid of pids) bump(byProject, pid, projectName.get(pid) || pid, fresh, cached);
  }
  const sort = (map) => [...map.values()].map((r) => ({ ...r, freshTokens: Math.round(r.freshTokens), cachedTokens: Math.round(r.cachedTokens), tokens: Math.round(r.tokens) })).sort((a, b) => b.tokens - a.tokens);
  const defaultCli = [...cliCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  return { byProject: sort(byProject), byMission: sort(byMission), total, fresh24, cached24, runs24, defaultCli };
}

function readLocalBudget() {
  try {
    const saved = localStorage.getItem("swarm.budgetUsd");
    if (saved != null && saved !== "") return saved;
  } catch {}
  return null;
}

function niceTop(max, metric) {
  if (metric === "tokens") {
    if (max <= 2) return 2;
    const mag = 10 ** Math.floor(Math.log10(max));
    const steps = [1, 2, 4, 5, 10];
    for (const st of steps) if (st * mag >= max) return st * mag;
    return 10 * mag;
  }
  // cost axis is in cents
  if (max <= 0) return 100; // $0 · $0.50 · $1.00 when nothing was spent
  if (max <= 2) return 2; // $0 · $0.01 · $0.02
  const dollars = max / 100;
  const mag = 10 ** Math.floor(Math.log10(dollars));
  for (const st of [1, 2, 4, 5, 10]) if (st * mag >= dollars) return st * mag * 100;
  return 10 * mag * 100;
}

function tickLabel(value, metric) {
  if (metric === "tokens") return fmtNum(value);
  const d = value / 100;
  if (d === 0) return "$0";
  return "$" + (d >= 100 ? Math.round(d).toString() : d.toFixed(2));
}

function BurnChart({ series, mode, metric }) {
  const wrapRef = useRef(null);
  const [size, setSize] = useState({ w: 640, h: 192 });
  const [hoverIdx, setHoverIdx] = useState(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.max(280, Math.round(rect.width));
      const nextH = Math.max(160, Math.round(rect.height || 192));
      setSize((prev) => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const w = size.w;
  const h = size.h;
  const padL = 56;
  const padR = 16;
  const padT = 14;
  const padB = 28;
  const plotW = Math.max(1, w - padL - padR);
  const plotH = Math.max(1, h - padT - padB);

  const valueOf = (d) => Number(metric === "tokens" ? d.tokens : d.costCents) || 0;
  const max = niceTop(Math.max(0, ...series.map(valueOf)), metric);
  const pts = series.map((d, i) => {
    const x = padL + (series.length <= 1 ? 0 : i / (series.length - 1)) * plotW;
    const y = padT + (1 - valueOf(d) / max) * plotH;
    return { x, y, d, i };
  });
  const line = pts.map((p) => p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" ");
  const area = pts.length ? `${pts[0].x.toFixed(1)},${h - padB} ${line} ${pts[pts.length - 1].x.toFixed(1)},${h - padB}` : "";
  const seen = new Set();
  const yTicks = [0, 0.5, 1].map((f) => ({ f, y: padT + (1 - f) * plotH, label: tickLabel(max * f, metric) })).filter((t) => {
    if (seen.has(t.label)) return false;
    seen.add(t.label);
    return true;
  });

  // Dynamically space x-axis labels (~72px apart) so they stay crisp and never collide
  const maxLabels = Math.max(2, Math.floor(plotW / 72));
  const labelEvery = Math.max(1, Math.ceil(Math.max(1, pts.length) / maxLabels));
  const hovered = hoverIdx != null && pts[hoverIdx] ? pts[hoverIdx] : null;

  const onPointerMove = (e) => {
    if (!pts.length || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const dist = Math.abs(pts[i].x - mx);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    setHoverIdx(best);
  };

  const bucketLabel = (t) => (mode === "hourly" ? timeKyiv(t).slice(0, 5) + " Kyiv" : String(t));

  return (
    <div
      ref={wrapRef}
      className="burn-chart-wrap relative w-full h-48 select-none"
      onMouseMove={onPointerMove}
      onMouseLeave={() => setHoverIdx(null)}
    >
      <svg
        width={w}
        height={h}
        viewBox={`0 0 ${w} ${h}`}
        className="burn-chart block w-full h-full"
        role="img"
        aria-label="Burn rate chart"
      >
        {yTicks.map((t) => (
          <g key={t.f}>
            <line x1={padL} x2={w - padR} y1={t.y} y2={t.y} style={{ stroke: "var(--chart-grid)" }} />
            <text x={padL - 8} y={t.y + 3.5} textAnchor="end" fontSize="10" fontFamily="JetBrains Mono, monospace" style={{ fill: "var(--chart-text)" }}>{t.label}</text>
          </g>
        ))}
        {area && <polygon points={area} style={{ fill: "var(--accent)", fillOpacity: 0.16 }} />}
        {line && <polyline points={line} fill="none" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" style={{ stroke: "var(--accent)" }} />}
        {pts.filter((_, i) => i % labelEvery === 0).map((p) => (
          <text key={p.d.t} x={p.x} y={h - 8} textAnchor="middle" fontSize="10" fontFamily="JetBrains Mono, monospace" style={{ fill: "var(--chart-text)" }}>
            {mode === "hourly" ? timeKyiv(p.d.t).slice(0, 5) : String(p.d.t).slice(5)}
          </text>
        ))}
        {hovered && (
          <line
            x1={hovered.x}
            x2={hovered.x}
            y1={padT}
            y2={h - padB}
            strokeDasharray="3 3"
            strokeWidth="1"
            style={{ stroke: "var(--accent)", strokeOpacity: 0.65 }}
          />
        )}
        {pts.map((p) => {
          const isHot = hovered && hovered.i === p.i;
          return (
            <g key={p.d.t + "c"}>
              {isHot && <circle cx={p.x} cy={p.y} r="7" style={{ fill: "var(--accent)", fillOpacity: 0.22 }} />}
              <circle
                cx={p.x}
                cy={p.y}
                r={isHot ? 4 : 2.5}
                style={{ fill: "var(--accent)", stroke: isHot ? "var(--surface-1)" : "none", strokeWidth: isHot ? 1.5 : 0 }}
              />
            </g>
          );
        })}
      </svg>
      {hovered && (
        <div
          className="burn-chart-tooltip mono"
          data-burn-tooltip="1"
          style={{
            left: hovered.x > w * 0.68 ? Math.max(8, hovered.x - 168) : Math.min(w - 168, hovered.x + 12),
            top: Math.max(6, Math.min(h - 62, hovered.y - 26)),
          }}
        >
          <div className="burn-chart-tooltip-time">{bucketLabel(hovered.d.t)}</div>
          <div className="burn-chart-tooltip-val">
            <span>{fmtNum(hovered.d.tokens)} tok</span>
            <span>·</span>
            <span>{fmtCost(hovered.d.costCents)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function ShareTable({ rows, nameOf, total, showSpend = false }) {
  return (
    <div className="overflow-x-auto scroll-thin">
      <table className="w-full min-w-[420px] text-left">
        <thead>
          <tr className="mono text-[10px] uppercase tracking-wider text-white/35">
            <th className="font-medium py-1 pr-2">Name</th>
            <th className="font-medium py-1 pr-2">Fresh</th>
            <th className="font-medium py-1 pr-2">Cached</th>
            <th className="font-medium py-1 pr-2">Tokens</th>
            {showSpend && <th className="font-medium py-1 pr-2">Spend</th>}
            <th className="font-medium py-1 w-[38%]">Share</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const share = total > 0 ? (Number(r.tokens || 0) / total) * 100 : 0;
            return (
              <tr key={r.key} className="border-t border-white/5 text-sm">
                <td className="py-1.5 pr-2 truncate max-w-[180px]" title={nameOf(r)}>{nameOf(r)}</td>
                <td className="py-1.5 pr-2 mono text-xs">{fmtNum(r.freshTokens ?? r.tokens)}</td>
                <td className="py-1.5 pr-2 mono text-xs text-white/70">{fmtNum(r.cachedTokens || 0)}</td>
                <td className="py-1.5 pr-2 mono text-xs text-white/70">{fmtNum(r.tokens)}</td>
                {showSpend && <td className="py-1.5 pr-2 mono text-xs">{fmtCost(r.costCents)}</td>}
                <td className="py-1.5">
                  <div className="flex items-center gap-2">
                    <div className="flex-1 h-1.5 rounded bg-white/10 overflow-hidden"><div className="h-full bg-accent" style={{ width: Math.min(100, share) + "%" }} /></div>
                    <span className="mono text-[10px] text-white/45 w-10 text-right">{share.toFixed(0)}%</span>
                  </div>
                </td>
              </tr>
            );
          })}
          {rows.length === 0 && <tr><td colSpan={showSpend ? 6 : 5} className="py-3 text-white/35 text-sm">No runs in the last 24 hours.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

export default function AnalyticsView({ subnav = null, state, subView = "overview", setSelected, loadLogs, onOpenAgents }) {
  const analytics = state.analytics || { hourly: [], daily: [], byAgent: [], byModel: [], avgCostCents: 0, todayCostCents: 0, spend24hCents: 0, tokens24h: 0, dailyBudgetUsd: state.dailyBudgetUsd };
  const [mode, setMode] = useState("hourly");
  const [metricChoice, setMetricChoice] = useState(null);
  const serverBudget = analytics.dailyBudgetUsd ?? state.dailyBudgetUsd;
  const [budgetText, setBudgetText] = useState(() => (serverBudget != null ? String(serverBudget) : ""));
  const [budgetSource, setBudgetSource] = useState("server");
  const [budgetErr, setBudgetErr] = useState("");
  const editingRef = useRef(false);
  const saveTimer = useRef(null);

  // The company daily budget lives on the server (/data). A value previously kept only in
  // this browser's localStorage is migrated up once, then the local copy is dropped.
  useEffect(() => {
    let cancelled = false;
    api("/api/budgets").then(async (d) => {
      if (cancelled) return;
      const company = d.company || {};
      const local = readLocalBudget();
      if (!company.stored && local != null && Number.isFinite(Number(local))) {
        try {
          await api("/api/budgets/company", { method: "PUT", body: JSON.stringify({ dailyUsd: Number(local) }) });
          if (!cancelled) { setBudgetText(String(Number(local))); setBudgetSource("server"); }
        } catch {}
      } else if (!editingRef.current) {
        const v = company.stored ? company.dailyUsd : company.effectiveUsd;
        setBudgetText(v != null ? String(v) : "");
      }
      try { localStorage.removeItem("swarm.budgetUsd"); } catch {}
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (editingRef.current) return;
    if (serverBudget != null) setBudgetText(String(serverBudget));
    else if (serverBudget === null) setBudgetText((t) => (budgetSource === "server" ? "" : t));
  }, [serverBudget]);

  useEffect(() => () => clearTimeout(saveTimer.current), []);

  const budgetUsd = budgetText === "" ? null : Number(budgetText);
  const budgetValid = budgetUsd != null && Number.isFinite(budgetUsd) && budgetUsd > 0;
  const today = Number(analytics.todayCostCents || 0);
  const pct = budgetValid ? (today / (budgetUsd * 100)) * 100 : 0;
  const tone = !budgetValid ? "border-white/10" : pct >= 100 ? "border-red-500/60 bg-red-500/10" : pct >= 80 ? "border-yellow-400/50 bg-yellow-400/10" : "border-white/10";

  const onBudget = (v) => {
    setBudgetText(v);
    setBudgetErr("");
    editingRef.current = true;
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      if (v !== "" && (!Number.isFinite(Number(v)) || Number(v) < 0)) { setBudgetErr("Enter a positive amount"); return; }
      try {
        await api("/api/budgets/company", { method: "PUT", body: JSON.stringify({ dailyUsd: v === "" ? null : Number(v) }) });
        setBudgetSource("server");
      } catch (e) {
        setBudgetErr(e.message);
      } finally {
        setTimeout(() => { editingRef.current = false; }, 2500);
      }
    }, 600);
  };

  // 24h rows when the server provides them (older servers: fall back to all-time rows).
  const agentRows24 = analytics.byAgent24h || analytics.byAgent || [];
  const modelRows24 = analytics.byModel24h || analytics.byModel || [];
  const agentTotal = useMemo(() => agentRows24.reduce((s, r) => s + Number(r.tokens || 0), 0), [analytics]);
  const modelTotal = useMemo(() => modelRows24.reduce((s, r) => s + Number(r.tokens || 0), 0), [analytics]);
  const spendShown = Number(analytics.spend24hCents || 0) > 0 || Number(analytics.todayCostCents || 0) > 0;
  const cliOf = (agentId) => state.agents?.find((a) => a.id === agentId)?.cli || null;
  const [missionsList, setMissionsList] = useState([]);
  const [projectsList, setProjectsList] = useState([]);
  const [breakdownErr, setBreakdownErr] = useState("");
  const loadBreakdown = useCallback(() => {
    setBreakdownErr("");
    Promise.all([api(MISSIONS_LIST_PATH), api("/api/projects")]).then(([m, p]) => {
      setMissionsList(m.missions || []);
      setProjectsList(p.projects || []);
    }).catch((e) => setBreakdownErr(e.message || "Could not load missions"));
  }, []);
  useEffect(() => { loadBreakdown(); const t = setInterval(() => { if (!isWsLive()) loadBreakdown(); }, 30000); return () => clearInterval(t); }, [loadBreakdown]);
  // Mission changes arrive over the shared socket; reload the breakdown coalesced.
  useEffect(() => {
    let timer = null;
    const off = onWsMessage((m) => {
      const missionReplay = m?.type === "sync_replay" && m.entity === "mission";
      if (!["mission", "mission_deleted", "missions_cleared", "sync_reset"].includes(m?.type) && !missionReplay) return;
      if (timer) return;
      timer = setTimeout(() => { timer = null; loadBreakdown(); }, 1000);
    });
    return () => { off(); if (timer) clearTimeout(timer); };
  }, [loadBreakdown]);
  const breakdown = useMemo(() => buildMissionBreakdown(state.runs || [], missionsList, projectsList), [state.runs, missionsList, projectsList]);
  const series = mode === "hourly" ? analytics.hourly || [] : analytics.daily || [];
  // Until the user picks, plot tokens when there is token volume but no recorded cost.
  const autoMetric = Number(analytics.spend24hCents || 0) === 0 && Number(analytics.tokens24h || 0) > 0 ? "tokens" : "cost";
  const metric = metricChoice || autoMetric;
  const fresh24 = analytics.freshTokens24h ?? breakdown.fresh24;
  const cached24 = analytics.cachedTokens24h ?? breakdown.cached24;
  const tokenSplit = Number(fresh24 || 0) + Number(cached24 || 0);
  const freshPct = tokenSplit > 0 ? Math.round((Number(fresh24 || 0) / tokenSplit) * 1000) / 10 : 0;
  const cacheHitPct = tokenSplit > 0 ? Math.round((Number(cached24 || 0) / tokenSplit) * 100) : 0;
  const kpis = [
    spendShown
      ? ["Spend 24h", fmtCost(analytics.spend24hCents), "today " + fmtCost(analytics.todayCostCents)]
      : ["Runs 24h", fmtNum(analytics.runs24h ?? breakdown.runs24), "CLI subscription · no per-token cost"],
  ];

  if (subView === "timeline") {
    return <TimelineView subnav={subnav} state={state} setSelected={setSelected} loadLogs={loadLogs} />;
  }

  // Overview and Usage & Spend are merged into one Overview.
  const showOverview = subView === "overview" || subView === "usage";
  const showUsage = false;

  return (
    <div className="pb-view scroll-thin page-shell" data-analytics-subview={subView}>
    <div className="pb-view-inner page-shell-inner">
      <PageHeader icon={ChartColumn} title="Analytics" subtitle="Token usage, runs, and agent quality" />
      {subnav}
      {(showOverview || showUsage) && <div className="grid grid-cols-1 sm:grid-cols-3 gap-2" data-analytics-kpis="1">
        <div className="glass px-3 py-3 sm:col-span-2" data-kpi-tokens="1">
          <div className="flex items-baseline justify-between gap-2">
            <div className="mono text-[10px] uppercase tracking-widest text-white/40">Tokens 24h</div>
            {tokenSplit > 0 && <div className="mono text-[10px] text-white/50">{cacheHitPct}% cache hit</div>}
          </div>
          <div className="mono text-xl font-bold mt-1">{fmtNum(analytics.tokens24h)}</div>
          <div className="mt-2 h-1.5 rounded-full bg-white/10 overflow-hidden flex" role="img" aria-label={"Fresh " + fmtNum(fresh24) + ", cached " + fmtNum(cached24)}>
            <div className="h-full kpi-fresh" style={{ width: freshPct + "%" }} />
            <div className="h-full kpi-cached" style={{ width: (tokenSplit > 0 ? 100 - freshPct : 0) + "%" }} />
          </div>
          <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 mono text-[10px] text-white/55">
            <span className="inline-flex items-center gap-1"><i className="kpi-dot kpi-fresh" />Fresh <strong className="text-white/85">{fmtNum(fresh24)}</strong> <span className="text-white/35">input + output</span></span>
            <span className="inline-flex items-center gap-1"><i className="kpi-dot kpi-cached" />Cached <strong className="text-white/85">{fmtNum(cached24)}</strong> <span className="text-white/35">prompt cache reads</span></span>
          </div>
        </div>
        {kpis.map(([label, val, hint]) => (
          <div key={label} className="glass px-3 py-3">
            <div className="mono text-[10px] uppercase tracking-widest text-white/40">{label}</div>
            <div className="mono text-xl font-bold mt-1">{val}</div>
            {hint && <div className="mono text-[10px] text-white/40 mt-0.5">{hint}</div>}
          </div>
        ))}
      </div>}

      {(showOverview || showUsage) && <section className="glass p-3 sm:p-4">
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 inline-flex items-center gap-1"><ChartColumn size={14} strokeWidth={1.75} />Burn rate</div>
          <div className="glass p-0.5 flex">
            <button type="button" onClick={() => setMode("hourly")} className={"h-7 px-2.5 rounded mono text-[11px] " + (mode === "hourly" ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>Hourly</button>
            <button type="button" onClick={() => setMode("daily")} className={"h-7 px-2.5 rounded mono text-[11px] " + (mode === "daily" ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>Daily</button>
          </div>
          <div className="glass p-0.5 flex" role="group" aria-label="Burn metric">
            <button type="button" onClick={() => setMetricChoice("cost")} aria-pressed={metric === "cost"} className={"h-7 px-2.5 rounded mono text-[11px] " + (metric === "cost" ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>Cost</button>
            <button type="button" onClick={() => setMetricChoice("tokens")} aria-pressed={metric === "tokens"} className={"h-7 px-2.5 rounded mono text-[11px] " + (metric === "tokens" ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>Tokens</button>
          </div>
          <div className="mono text-[10px] text-white/30 ml-auto">{mode === "hourly" ? "last 24 hours" : "last 30 days"}</div>
        </div>
        <BurnChart series={series} mode={mode} metric={metric} />
      </section>}

      {showOverview && <QualityPanel />}

      {showOverview && <section className="glass p-3 sm:p-4" data-agent-usage-table="1">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2 min-w-0">
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Agent usage</div>
            {budgetValid && (
              <span className={"mono text-[10px] px-2 py-0.5 rounded-full border " + (pct >= 100 ? "border-red-500/50 text-red-300" : pct >= 80 ? "border-yellow-400/50 text-yellow-300" : "border-white/15 text-white/60")}>
                Daily cap {fmtCost(today)} / ${Number(budgetUsd).toFixed(2)} ({pct.toFixed(0)}%)
              </span>
            )}
          </div>
          {onOpenAgents && (
            <Button variant="ghost" size="sm" onClick={onOpenAgents} data-action="edit-caps-agents">
              Configure in Machines › Agents <ArrowRight size={12} strokeWidth={1.75} />
            </Button>
          )}
        </div>
        <div className="overflow-x-auto scroll-thin">
          <table className="w-full min-w-[520px] text-left">
            <thead>
              <tr className="mono text-[10px] uppercase tracking-wider text-white/40">
                <th className="font-medium py-1.5 pr-3">Agent</th>
                <th className="font-medium py-1.5 pr-3">Tokens 24h</th>
                <th className="font-medium py-1.5 pr-3">Fresh</th>
                <th className="font-medium py-1.5 pr-3">Cached</th>
                {spendShown && <th className="font-medium py-1.5 pr-3">Today</th>}
                {spendShown && <th className="font-medium py-1.5 pr-3">Month</th>}
                <th className="font-medium py-1.5 w-[28%]">Cap</th>
              </tr>
            </thead>
            <tbody>
              {(state.agents || []).map((agent) => {
                const b = agent.budget || {};
                const row24 = agentRows24.find((r) => r.agentId === agent.id || r.key === agent.id);
                const hasCap = b.dailyUsd != null || b.monthlyUsd != null;
                const capPct = b.dailyUsd != null ? (b.dailyPct || 0) : (b.monthlyPct || 0);
                const capTone = capPct >= 100 ? "bg-red-500" : capPct >= 80 ? "bg-yellow-400" : "bg-accent";
                const capLabel = [
                  b.dailyUsd != null ? "$" + (Number(b.dailyUsd) % 1 ? Number(b.dailyUsd).toFixed(2) : Number(b.dailyUsd).toFixed(0)) + "/d" : null,
                  b.monthlyUsd != null ? "$" + (Number(b.monthlyUsd) % 1 ? Number(b.monthlyUsd).toFixed(2) : Number(b.monthlyUsd).toFixed(0)) + "/m" : null,
                ].filter(Boolean).join(" · ");
                return (
                  <tr key={agent.id} className="border-t border-white/[0.06] text-sm">
                    <td className="py-2 pr-3 font-medium truncate max-w-[180px]" title={agent.name}>{agent.name}</td>
                    <td className="py-2 pr-3 mono text-xs text-white/75 tabular-nums">{fmtNum(row24?.tokens || 0)}</td>
                    <td className="py-2 pr-3 mono text-xs text-white/60 tabular-nums">{fmtNum(row24?.freshTokens ?? row24?.tokens ?? 0)}</td>
                    <td className="py-2 pr-3 mono text-xs text-white/60 tabular-nums">{fmtNum(row24?.cachedTokens || 0)}</td>
                    {spendShown && <td className="py-2 pr-3 mono text-xs tabular-nums">{fmtCost(b.spentTodayCents || 0)}</td>}
                    {spendShown && <td className="py-2 pr-3 mono text-xs text-white/75 tabular-nums">{fmtCost(b.spentMonthCents || 0)}</td>}
                    <td className="py-2">
                      {hasCap ? (
                        <div className="flex items-center gap-2">
                          <div className="flex-1 h-1.5 rounded bg-white/10 overflow-hidden">
                            <div className={"h-full " + capTone} style={{ width: Math.min(100, capPct) + "%" }} />
                          </div>
                          <span className="mono text-[10px] text-white/60 whitespace-nowrap tabular-nums">{capLabel} · {Math.round(capPct)}%</span>
                        </div>
                      ) : (
                        <span className="mono text-[11px] text-white/40">No cap</span>
                      )}
                    </td>
                  </tr>
                );
              })}
              {(state.agents || []).length === 0 && (
                <tr><td colSpan={5} className="py-3 text-white/40 text-sm">No agents registered.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>}

      {showOverview && (
        <div className="grid lg:grid-cols-2 gap-3" data-analytics-breakdown="1">
          <section className="glass p-3 sm:p-4 min-w-0">
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 mb-2">Per project · 24h</div>
            {breakdownErr ? <LoadError compact title="project breakdown" message={breakdownErr} onRetry={loadBreakdown} /> : (
              <ShareTable rows={breakdown.byProject} total={breakdown.total} nameOf={(r) => r.name} />
            )}
          </section>
          <section className="glass p-3 sm:p-4 min-w-0">
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 mb-2">Per mission · 24h</div>
            {breakdownErr ? <LoadError compact title="mission breakdown" message={breakdownErr} onRetry={loadBreakdown} /> : (
              <ShareTable rows={breakdown.byMission} total={breakdown.total} nameOf={(r) => r.name} />
            )}
          </section>
        </div>
      )}

      {(showOverview || showUsage) && <div className="grid gap-3">
        <section className="glass p-3 sm:p-4 min-w-0">
          <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 mb-2">Per model · 24h</div>
          <ShareTable showSpend={spendShown} rows={modelRows24.map((r) => ({ ...r, key: r.model }))} total={modelTotal} nameOf={(r) => (!r.model || r.model === "(unknown)") ? ("CLI default" + (breakdown.defaultCli ? " · " + breakdown.defaultCli : "")) : r.model} />
        </section>
      </div>}
    </div>
    </div>
  );
}

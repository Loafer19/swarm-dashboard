import React, { useEffect, useMemo, useRef, useState } from "react";
import { ChartColumn } from "lucide-react";
import { api, fmtCost, fmtNum, timeKyiv } from "../App.jsx";
import { BudgetEditor } from "../features/BudgetBars.jsx";
import { Input } from "../ui/index.js";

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
  const w = 640;
  const h = 188;
  const padL = 48;
  const padR = 12;
  const padT = 12;
  const padB = 28;
  const valueOf = (d) => Number(metric === "tokens" ? d.tokens : d.costCents) || 0;
  const max = niceTop(Math.max(0, ...series.map(valueOf)), metric);
  const pts = series.map((d, i) => {
    const x = padL + (series.length <= 1 ? 0 : i / (series.length - 1)) * (w - padL - padR);
    const y = padT + (1 - valueOf(d) / max) * (h - padT - padB);
    return { x, y, d };
  });
  const line = pts.map((p) => p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" ");
  const area = pts.length ? `${pts[0].x.toFixed(1)},${h - padB} ${line} ${pts[pts.length - 1].x.toFixed(1)},${h - padB}` : "";
  const seen = new Set();
  const yTicks = [0, 0.5, 1].map((f) => ({ f, y: padT + (1 - f) * (h - padT - padB), label: tickLabel(max * f, metric) })).filter((t) => {
    if (seen.has(t.label)) return false;
    seen.add(t.label);
    return true;
  });
  const labelEvery = mode === "hourly" ? 3 : 5;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="burn-chart block w-full h-48">
      {yTicks.map((t) => (
        <g key={t.f}>
          <line x1={padL} x2={w - padR} y1={t.y} y2={t.y} style={{ stroke: "var(--chart-grid)" }} />
          <text x={padL - 6} y={t.y + 3} textAnchor="end" fontSize="10" fontFamily="JetBrains Mono, monospace" style={{ fill: "var(--chart-text)" }}>{t.label}</text>
        </g>
      ))}
      {area && <polygon points={area} style={{ fill: "var(--accent)", fillOpacity: 0.16 }} />}
      {line && <polyline points={line} fill="none" strokeWidth="2" style={{ stroke: "var(--accent)" }} />}
      {pts.filter((_, i) => i % labelEvery === 0).map((p) => (
        <text key={p.d.t} x={p.x} y={h - 8} textAnchor="middle" fontSize="9" fontFamily="JetBrains Mono, monospace" style={{ fill: "var(--chart-text)" }}>
          {mode === "hourly" ? timeKyiv(p.d.t).slice(0, 5) : String(p.d.t).slice(5)}
        </text>
      ))}
      {pts.map((p) => <circle key={p.d.t + "c"} cx={p.x} cy={p.y} r="2.5" style={{ fill: "var(--accent)" }}><title>{p.d.t}: {fmtCost(p.d.costCents)} · {fmtNum(p.d.tokens)} tok</title></circle>)}
    </svg>
  );
}

function ShareTable({ rows, nameOf, total }) {
  return (
    <div className="overflow-x-auto scroll-thin">
      <table className="w-full min-w-[420px] text-left">
        <thead>
          <tr className="mono text-[10px] uppercase tracking-wider text-white/35">
            <th className="font-medium py-1 pr-2">Name</th>
            <th className="font-medium py-1 pr-2">Spend</th>
            <th className="font-medium py-1 pr-2">Tokens</th>
            <th className="font-medium py-1 w-[38%]">Share</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const share = total > 0 ? (r.costCents / total) * 100 : 0;
            return (
              <tr key={r.key} className="border-t border-white/5 text-sm">
                <td className="py-1.5 pr-2 truncate max-w-[180px]" title={nameOf(r)}>{nameOf(r)}</td>
                <td className="py-1.5 pr-2 mono text-xs">{fmtCost(r.costCents)}</td>
                <td className="py-1.5 pr-2 mono text-xs text-white/70">{fmtNum(r.tokens)}</td>
                <td className="py-1.5">
                  <div className="flex items-center gap-2">
                    <div className="flex-1 h-1.5 rounded bg-white/10 overflow-hidden"><div className="h-full bg-accent" style={{ width: Math.min(100, share) + "%" }} /></div>
                    <span className="mono text-[10px] text-white/45 w-10 text-right">{share.toFixed(0)}%</span>
                  </div>
                </td>
              </tr>
            );
          })}
          {rows.length === 0 && <tr><td colSpan={4} className="py-3 text-white/35 text-sm">No cost events in range.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

export default function AnalyticsView({ state }) {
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

  const agentTotal = useMemo(() => (analytics.byAgent || []).reduce((s, r) => s + Number(r.costCents || 0), 0), [analytics]);
  const modelTotal = useMemo(() => (analytics.byModel || []).reduce((s, r) => s + Number(r.costCents || 0), 0), [analytics]);
  const series = mode === "hourly" ? analytics.hourly || [] : analytics.daily || [];
  // Until the user picks, plot tokens when there is token volume but no recorded cost.
  const autoMetric = Number(analytics.spend24hCents || 0) === 0 && Number(analytics.tokens24h || 0) > 0 ? "tokens" : "cost";
  const metric = metricChoice || autoMetric;
  const kpis = [
    ["Spend today", fmtCost(analytics.todayCostCents)],
    ["Spend 24h", fmtCost(analytics.spend24hCents)],
    ["Tokens 24h", fmtNum(analytics.tokens24h)],
    ["Avg cost / run", fmtCost(analytics.avgCostCents)],
  ];

  return (
    <div className="h-full min-w-0 overflow-y-auto scroll-thin p-3 lg:p-5 space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        {kpis.map(([label, val]) => (
          <div key={label} className="glass px-3 py-3">
            <div className="mono text-[10px] uppercase tracking-widest text-white/40">{label}</div>
            <div className="mono text-xl font-bold mt-1">{val}</div>
          </div>
        ))}
      </div>

      <section className="glass p-3 sm:p-4">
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
      </section>

      <section className={"glass p-3 sm:p-4 border " + tone}>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45">Daily budget</div>
            <div className="text-sm text-white/70 mt-1">Today {fmtCost(today)}{budgetValid ? " of $" + Number(budgetUsd).toFixed(2) : ""}</div>
          </div>
          <label className="mono text-[11px] text-white/50 ml-auto">USD
            <Input type="number" min="0" step="1" value={budgetText} onChange={(e) => onBudget(e.target.value)} placeholder={state.dailyBudgetUsd != null ? String(state.dailyBudgetUsd) : "unset"} className="ml-2 w-24" />
          </label>
        </div>
        <div className="mt-3 h-2 rounded bg-white/10 overflow-hidden">
          <div className={"h-full " + (pct >= 100 ? "bg-red-500" : pct >= 80 ? "bg-yellow-400" : "bg-accent")} style={{ width: Math.min(100, budgetValid ? pct : 0) + "%" }} />
        </div>
        <div className="mt-1 mono text-[10px] text-white/40">
          {budgetErr ? <span className="text-red-300">{budgetErr}</span> : !budgetValid ? "Set a daily budget. Saved on the server for every browser (default: DAILY_BUDGET_USD)." : pct >= 100 ? "Over budget" : pct >= 80 ? "Warning — 80% of today's budget" : pct.toFixed(0) + "% of today's budget · saved on server"}
        </div>
      </section>

      <section className="glass p-3 sm:p-4">
        <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 mb-3">Agent budgets</div>
        <div className="grid md:grid-cols-2 gap-3">
          {(state.agents || []).map((agent) => (
            <div key={agent.id} className={"rounded-md border p-3 " + (agent.budget?.level === "over" ? "border-red-500/50 bg-red-500/10" : agent.budget?.level === "warn" ? "border-yellow-400/40 bg-yellow-400/10" : "border-white/10")}>
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="text-sm font-medium truncate">{agent.name}</div>
                <div className="mono text-[10px] uppercase text-white/40">{agent.budget?.level || "ok"}</div>
              </div>
              <BudgetEditor agent={agent} />
            </div>
          ))}
        </div>
      </section>

      <div className="grid lg:grid-cols-2 gap-3">
        <section className="glass p-3 sm:p-4 min-w-0">
          <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 mb-2">Per agent · 30d</div>
          <ShareTable rows={(analytics.byAgent || []).map((r) => ({ ...r, key: r.agentId }))} total={agentTotal} nameOf={(r) => r.name || state.agents.find((a) => a.id === r.agentId)?.name || r.agentId} />
        </section>
        <section className="glass p-3 sm:p-4 min-w-0">
          <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 mb-2">Per model · 30d</div>
          <ShareTable rows={(analytics.byModel || []).map((r) => ({ ...r, key: r.model }))} total={modelTotal} nameOf={(r) => r.model} />
        </section>
      </div>
    </div>
  );
}

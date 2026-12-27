import React, { useEffect, useMemo, useState } from "react";
import { ChartColumn } from "lucide-react";
import { fmtCost, fmtNum, timeKyiv } from "../App.jsx";
import { BudgetEditor } from "../features/BudgetBars.jsx";
import { Input } from "../ui/index.js";

function initialBudget(server) {
  try {
    const saved = localStorage.getItem("swarm.budgetUsd");
    if (saved != null && saved !== "") return saved;
  } catch {}
  return server != null ? String(server) : "";
}

function BurnChart({ series, mode }) {
  const w = 640;
  const h = 188;
  const padL = 44;
  const padR = 12;
  const padT = 12;
  const padB = 28;
  const max = Math.max(1, ...series.map((d) => Number(d.costCents) || 0));
  const pts = series.map((d, i) => {
    const x = padL + (series.length <= 1 ? 0 : i / (series.length - 1)) * (w - padL - padR);
    const y = padT + (1 - (Number(d.costCents) || 0) / max) * (h - padT - padB);
    return { x, y, d };
  });
  const line = pts.map((p) => p.x.toFixed(1) + "," + p.y.toFixed(1)).join(" ");
  const area = pts.length ? `${pts[0].x.toFixed(1)},${h - padB} ${line} ${pts[pts.length - 1].x.toFixed(1)},${h - padB}` : "";
  const yTicks = [0, 0.5, 1].map((f) => ({ y: padT + (1 - f) * (h - padT - padB), label: "$" + ((max * f) / 100).toFixed(f === 0 ? 0 : 2) }));
  const labelEvery = mode === "hourly" ? 3 : 5;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="block w-full h-48">
      {yTicks.map((t) => (
        <g key={t.label + t.y}>
          <line x1={padL} x2={w - padR} y1={t.y} y2={t.y} stroke="rgba(255,255,255,0.06)" />
          <text x={padL - 6} y={t.y + 3} textAnchor="end" fill="rgba(255,255,255,0.35)" fontSize="10" fontFamily="JetBrains Mono, monospace">{t.label}</text>
        </g>
      ))}
      {area && <polygon points={area} fill="rgba(255,85,0,0.16)" />}
      {line && <polyline points={line} fill="none" stroke="#ff5500" strokeWidth="2" />}
      {pts.filter((_, i) => i % labelEvery === 0).map((p) => (
        <text key={p.d.t} x={p.x} y={h - 8} textAnchor="middle" fill="rgba(255,255,255,0.35)" fontSize="9" fontFamily="JetBrains Mono, monospace">
          {mode === "hourly" ? timeKyiv(p.d.t).slice(0, 5) : String(p.d.t).slice(5)}
        </text>
      ))}
      {pts.map((p) => <circle key={p.d.t + "c"} cx={p.x} cy={p.y} r="2.5" fill="#ff7a33"><title>{p.d.t}: {fmtCost(p.d.costCents)} · {fmtNum(p.d.tokens)} tok</title></circle>)}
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
  const [budgetText, setBudgetText] = useState(() => initialBudget(analytics.dailyBudgetUsd ?? state.dailyBudgetUsd));

  useEffect(() => {
    if (budgetText === "" && (analytics.dailyBudgetUsd != null || state.dailyBudgetUsd != null)) {
      const v = analytics.dailyBudgetUsd ?? state.dailyBudgetUsd;
      if (v != null && localStorage.getItem("swarm.budgetUsd") == null) setBudgetText(String(v));
    }
  }, [analytics.dailyBudgetUsd, state.dailyBudgetUsd, budgetText]);

  const budgetUsd = budgetText === "" ? null : Number(budgetText);
  const budgetValid = budgetUsd != null && Number.isFinite(budgetUsd) && budgetUsd > 0;
  const today = Number(analytics.todayCostCents || 0);
  const pct = budgetValid ? (today / (budgetUsd * 100)) * 100 : 0;
  const tone = !budgetValid ? "border-white/10" : pct >= 100 ? "border-red-500/60 bg-red-500/10" : pct >= 80 ? "border-yellow-400/50 bg-yellow-400/10" : "border-white/10";

  const onBudget = (v) => {
    setBudgetText(v);
    try {
      if (v === "") localStorage.removeItem("swarm.budgetUsd");
      else localStorage.setItem("swarm.budgetUsd", v);
    } catch {}
  };

  const agentTotal = useMemo(() => (analytics.byAgent || []).reduce((s, r) => s + Number(r.costCents || 0), 0), [analytics]);
  const modelTotal = useMemo(() => (analytics.byModel || []).reduce((s, r) => s + Number(r.costCents || 0), 0), [analytics]);
  const series = mode === "hourly" ? analytics.hourly || [] : analytics.daily || [];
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
          <div className="mono text-[10px] text-white/30 ml-auto">{mode === "hourly" ? "last 24 hours" : "last 30 days"}</div>
        </div>
        <BurnChart series={series} mode={mode} />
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
          {!budgetValid ? "Set a daily budget. The server default comes from DAILY_BUDGET_USD." : pct >= 100 ? "Over budget" : pct >= 80 ? "Warning — 80% of today's budget" : pct.toFixed(0) + "% of today's budget"}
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

import React, { useEffect, useState } from "react";
import { api, fmtCost } from "../App.jsx";
import { pushToast } from "../toast.js";

function Bar({ label, spentCents, capUsd, pct }) {
  const level = pct == null ? "ok" : pct >= 100 ? "over" : pct >= 80 ? "warn" : "ok";
  const color = level === "over" ? "bg-red-500" : level === "warn" ? "bg-yellow-400" : "bg-accent";
  return (
    <div>
      <div className="flex justify-between mono text-[10px] text-white/50">
        <span className="uppercase tracking-wider">{label}</span>
        <span>{fmtCost(spentCents)}{capUsd != null ? " / $" + Number(capUsd).toFixed(2) : " · no cap"}{pct != null ? " · " + Math.round(pct) + "%" : ""}</span>
      </div>
      <div className="mt-1 h-1.5 rounded bg-white/10 overflow-hidden">
        <div className={"h-full " + color} style={{ width: Math.min(100, pct || 0) + "%" }} />
      </div>
    </div>
  );
}

export function BudgetBars({ budget }) {
  if (!budget) return null;
  return (
    <div className="space-y-1.5">
      <Bar label="today" spentCents={budget.spentTodayCents} capUsd={budget.dailyUsd} pct={budget.dailyPct} />
      <Bar label="month" spentCents={budget.spentMonthCents} capUsd={budget.monthlyUsd} pct={budget.monthlyPct} />
    </div>
  );
}

export function BudgetEditor({ agent }) {
  const budget = agent?.budget || {};
  const [daily, setDaily] = useState(budget.dailyUsd ?? "");
  const [monthly, setMonthly] = useState(budget.monthlyUsd ?? "");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setDaily(budget.dailyUsd ?? "");
    setMonthly(budget.monthlyUsd ?? "");
  }, [agent?.id, budget.dailyUsd, budget.monthlyUsd]);
  const save = async () => {
    setBusy(true);
    try {
      await api("/api/budgets/" + encodeURIComponent(agent.id), {
        method: "PUT",
        body: JSON.stringify({
          dailyUsd: daily === "" ? null : Number(daily),
          monthlyUsd: monthly === "" ? null : Number(monthly),
        }),
      });
      pushToast({ ok: true, text: "budget saved" });
    } catch (e) {
      pushToast({ ok: false, text: e.message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <BudgetBars budget={budget} />
      <div className="flex flex-wrap items-end gap-2">
        <label className="mono text-[10px] text-white/45">Daily USD
          <input type="number" min="0" step="0.5" value={daily} onChange={(e) => setDaily(e.target.value)} placeholder="none" className="mt-1 block w-24 bg-black/40 border border-white/10 rounded-md px-2 py-1 text-white outline-none focus:border-accent" />
        </label>
        <label className="mono text-[10px] text-white/45">Monthly USD
          <input type="number" min="0" step="1" value={monthly} onChange={(e) => setMonthly(e.target.value)} placeholder="none" className="mt-1 block w-24 bg-black/40 border border-white/10 rounded-md px-2 py-1 text-white outline-none focus:border-accent" />
        </label>
        <button type="button" disabled={busy} onClick={save} className="mono text-[11px] px-2.5 py-1 rounded-md bg-accent text-black font-bold disabled:opacity-40">{busy ? "…" : "Save"}</button>
      </div>
      <div className="mono text-[10px] text-white/30">Empty clears a cap. Warns at 80% and 100%.</div>
    </div>
  );
}

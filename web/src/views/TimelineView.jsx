import React, { useMemo, useState } from "react";
import { ChartColumn, GanttChart } from "lucide-react";
import { statusColor, fmtCost, fmtDur, fmtNum, timeKyiv } from "../App.jsx";
import { statusTone } from "../ui/Badge.jsx";
import { StuckBadge, FailedBadge } from "./CardsView.jsx";
import { Button, PageHeader } from "../ui/index.js";

const WINDOWS = [
  { id: "1h", ms: 3600000, label: "1h" },
  { id: "6h", ms: 6 * 3600000, label: "6h" },
  { id: "24h", ms: 24 * 3600000, label: "24h" },
];
const ACTIVE = new Set(["running", "queued", "starting"]);

function ticksFor(windowMs, start, end) {
  const spanH = windowMs / 3600000;
  const step = spanH <= 1 ? 10 * 60000 : spanH <= 6 ? 3600000 : 3 * 3600000;
  const ticks = [];
  const first = Math.ceil(start / step) * step;
  for (let t = first; t <= end; t += step) ticks.push(t);
  return ticks;
}

function place(runs, start, end) {
  const sorted = [...runs].sort((a, b) => a.start - b.start);
  const tracks = [];
  return sorted.map((r) => {
    let track = 0;
    while (tracks[track] != null && tracks[track] > r.start) track++;
    tracks[track] = r.end;
    return { ...r, track };
  });
}

export default function TimelineView({ subnav = null, state, setSelected, loadLogs }) {
  const [windowId, setWindowId] = useState("6h");
  const [tip, setTip] = useState(null);
  const win = WINDOWS.find((w) => w.id === windowId) || WINDOWS[1];
  const now = Date.now();
  const start = now - win.ms;
  const end = now;

  const lanes = useMemo(() => {
    const agents = [...state.agents].sort((a, b) => (a.status === "running" ? -1 : 0) - (b.status === "running" ? -1 : 0) || a.name.localeCompare(b.name));
    return agents.map((agent) => {
      const bars = [];
      for (const r of state.runs) {
        if (r.agentId !== agent.id) continue;
        const rs = new Date(r.startedAt || r.createdAt || 0).getTime();
        if (!Number.isFinite(rs)) continue;
        const open = !r.finishedAt || ACTIVE.has(r.status);
        const re = open ? now : new Date(r.finishedAt).getTime();
        if (re < start || rs > end) continue;
        bars.push({ run: r, start: Math.max(rs, start), end: Math.min(re, end), rawStart: rs, rawEnd: re });
      }
      const placed = place(bars, start, end);
      const tracks = placed.reduce((m, b) => Math.max(m, b.track + 1), 1);
      return { agent, placed, tracks };
    });
  }, [state, start, end, now]);

  const ticks = ticksFor(win.ms, start, end);
  const xOf = (t) => ((t - start) / win.ms) * 100;
  const labelCol = "w-[92px] sm:w-[140px]";

  const openRun = (run) => {
    setSelected({ kind: "run", id: run.id });
    loadLogs("?runs=" + encodeURIComponent(run.id));
  };

  return (
    <div className="h-full min-w-0 flex flex-col page-timeline overflow-hidden">
      <PageHeader icon={ChartColumn} title="Analytics" subtitle="Token usage, runs, and agent quality" />
      {subnav}
      <div className="flex flex-wrap items-center gap-2">
        <div className="mono text-[10px] uppercase tracking-[0.25em] text-white/45 inline-flex items-center gap-1"><GanttChart size={14} strokeWidth={1.75} />Run timeline</div>
        <div className="glass p-0.5 flex">
          {WINDOWS.map((w) => (
            <Button key={w.id} variant={windowId === w.id ? "primary" : "ghost"} size="sm" onClick={() => setWindowId(w.id)}>{w.label}</Button>
          ))}
        </div>
        <div className="mono text-[10px] text-white/35 ml-auto">{lanes.reduce((s, l) => s + l.placed.length, 0)} bars</div>
      </div>
      <div className="flex-1 min-h-0 min-w-0 glass overflow-auto scroll-thin">
        <div className="min-w-[680px]">
          <div className="flex border-b border-white/5 sticky top-0 z-20" style={{ background: "#0c0e13" }}>
            <div className={labelCol + " shrink-0 sticky left-0 z-30 px-2 py-2 mono text-[10px] text-white/35"} style={{ background: "#0c0e13" }}>agent</div>
            <div className="relative flex-1 h-8">
              {ticks.map((t) => (
                <div key={t} className="absolute top-0 h-full border-l border-white/10" style={{ left: xOf(t) + "%" }}>
                  <span className="mono text-[9px] text-white/35 pl-1">{timeKyiv(t).slice(0, 5)}</span>
                </div>
              ))}
              <div className="absolute top-0 h-full border-l border-accent/70" style={{ left: "100%" }} />
            </div>
          </div>
          {lanes.map(({ agent, placed, tracks }) => (
            <div key={agent.id} className="flex border-b border-white/5" style={{ minHeight: Math.max(40, tracks * 22 + 10) }}>
              <button type="button" onClick={() => setSelected({ kind: "agent", id: agent.id })} className={labelCol + " shrink-0 sticky left-0 z-10 px-2 py-2 text-left hover:text-accent min-w-0"} style={{ background: "#0b0d12" }}>
                <div className="text-xs truncate" title={agent.name}>{agent.name}</div>
                {(agent.stuck || agent.failed) && (
                  <div className="timeline-label-badge mt-0.5 flex flex-wrap gap-1">
                    {agent.stuck ? <StuckBadge minutes={agent.stuckMinutes} /> : <FailedBadge />}
                  </div>
                )}
                <div className="mono text-[9px] text-white/35 truncate">{agent.status}</div>
              </button>
              <div className="relative flex-1 my-1">
                {ticks.map((t) => <div key={t} className="absolute top-0 bottom-0 border-l border-white/5" style={{ left: xOf(t) + "%" }} />)}
                {placed.map((b) => {
                  const left = xOf(b.start);
                  const width = Math.max(0.6, xOf(b.end) - left);
                  const color = statusColor(b.run.status);
                  return (
                    <button
                      key={b.run.id}
                      type="button"
                      title={(b.run.issueIdentifier || "") + " " + (b.run.issueTitle || b.run.status)}
                      onClick={() => openRun(b.run)}
                      onMouseEnter={(e) => setTip({ run: b.run, x: e.clientX, y: e.clientY })}
                      onMouseMove={(e) => setTip({ run: b.run, x: e.clientX, y: e.clientY })}
                      onMouseLeave={() => setTip(null)}
                      className={"absolute rounded-md border hover:brightness-125 " + (b.run.stuck ? "stuck-stripe border-amber-300/70" : "border-white/10")}
                      style={{ left: left + "%", width: width + "%", top: 4 + b.track * 22, height: 16, background: "color-mix(in srgb, " + color + " 80%, transparent)" }}
                    />
                  );
                })}
              </div>
            </div>
          ))}
          {lanes.length === 0 && <div className="p-8 text-center text-white/35 text-sm">No agents in this filter.</div>}
        </div>
      </div>
      {tip && (
        <div className="ui-tooltip fixed pointer-events-none space-y-0.5" role="tooltip" style={{ left: Math.min(tip.x + 12, (typeof window !== "undefined" ? window.innerWidth : 800) - 270), top: Math.max(8, tip.y - 78) }}>
          <div className="text-white/90">{state.agents.find((a) => a.id === tip.run.agentId)?.name}</div>
          <div className="text-accent/90">{tip.run.issueIdentifier} <span className="text-white/70">{tip.run.issueTitle}</span></div>
          <div className={"status-" + statusTone(tip.run.stuck ? "stuck" : tip.run.status)}>{tip.run.status}{tip.run.stuck ? " · STUCK" + (tip.run.stuckMinutes ? " " + tip.run.stuckMinutes + "m" : "") : ""} · {fmtDur(tip.run.startedAt || tip.run.createdAt, tip.run.finishedAt)}</div>
          <div className="text-white/50">{fmtNum((tip.run.inputTokens || 0) + (tip.run.outputTokens || 0))} tok · {fmtCost(tip.run.costCents)}{tip.run.model ? " · " + tip.run.model : ""}</div>
        </div>
      )}
    </div>
  );
}

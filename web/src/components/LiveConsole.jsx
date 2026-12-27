import React, { useEffect, useMemo, useRef, useState } from "react";
import { fmtDur, statusColor, timeKyiv } from "../App.jsx";
import { StatusPill } from "../views/CardsView.jsx";

const FILTERS = [
  { id: "all", label: "all" },
  { id: "tools", label: "tools" },
  { id: "warnings", label: "warnings" },
  { id: "errors", label: "errors" },
];

function matches(line, filter) {
  if (filter === "all") return true;
  const text = (line.message || "") + " " + (line.type || "");
  if (filter === "tools") return line.type === "tool" || /\b(read_file|edit|bash|search|grep|write_file)\b/.test(text);
  if (filter === "warnings") return line.level === "warn" || line.level === "warning" || /^warn\b/i.test(line.message || "");
  if (filter === "errors") return line.level === "error" || line.stream === "stderr";
  return true;
}

function tone(line) {
  if (line.level === "error" || line.stream === "stderr" && line.level !== "warn") return "text-red-300";
  if (line.level === "warn" || line.level === "warning") return "text-yellow-200";
  if (line.type === "step") return "text-orange-300";
  if (line.type === "tool") return "text-sky-300";
  return "text-white/75";
}

export default function LiveConsole({ logs, agents, runs, focus, tall = false }) {
  const [follow, setFollow] = useState(true);
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState([]);
  const [filter, setFilter] = useState("all");
  const [copied, setCopied] = useState(false);
  const ref = useRef(null);
  const source = paused ? frozen : logs;
  const shown = useMemo(() => (source || []).filter((l) => matches(l, filter)), [source, filter]);
  const run = focus?.run;
  useEffect(() => {
    if (follow && !paused && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [shown, follow, paused]);

  const togglePause = () => {
    if (!paused) setFrozen(logs);
    setPaused((v) => !v);
  };
  const copy = async () => {
    const text = shown.map((l) => timeKyiv(l.at) + "  " + (l.message || "")).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { setCopied(false); }
  };
  const nameOf = (id) => agents.find((a) => a.id === id)?.name || "";
  const meta = run
    ? fmtDur(run.startedAt || run.createdAt, run.finishedAt) + (run.issueIdentifier ? " · " + run.issueIdentifier : "")
    : "";

  return (
    <div className="flex flex-col min-h-0 gap-2">
      <div className="flex flex-col gap-1.5 shrink-0 select-none">
        <div className="flex items-center gap-1.5 min-w-0">
          {run ? <StatusPill status={run.status} /> : <span className="mono text-[10px] text-white/40">no run</span>}
          {run?.stuck && <span className="mono text-[10px] tracking-wider px-1.5 py-0.5 rounded-md border border-amber-400/70 text-amber-200 bg-amber-400/10 shrink-0">STUCK{run.stuckMinutes ? " " + run.stuckMinutes + "m" : ""}</span>}
          <span className="mono text-[10px] text-white/45 truncate min-w-0" title={meta}>{meta}</span>
        </div>
        <div className="flex items-center gap-1.5 min-w-0">
          <div className="seg" role="group" aria-label="Log filter">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" data-on={filter === f.id ? "1" : "0"} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>
            ))}
          </div>
          <div className="seg ml-auto">
            <button type="button" data-on={follow ? "1" : "0"} aria-pressed={follow} onClick={() => setFollow((v) => !v)}>follow</button>
            <button type="button" data-on={paused ? "1" : "0"} aria-pressed={paused} onClick={togglePause}>{paused ? "resume" : "pause"}</button>
            <button type="button" onClick={copy}>{copied ? "copied" : "copy"}</button>
          </div>
        </div>
      </div>
      <div className={"relative bg-black/55 border border-white/[0.06] rounded-md min-w-0 " + (tall ? "flex-1 min-h-[240px]" : "h-56")}>
        <div
          ref={ref}
          onScroll={(e) => {
            const el = e.currentTarget;
            const near = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
            if (!paused) setFollow(near);
          }}
          className="absolute inset-0 overflow-auto scroll-thin px-2.5 py-2 mono text-[11px] leading-[1.55]"
        >
          {shown.length === 0 && <div className="text-white/30 px-0.5">— no log events —</div>}
          {shown.map((l) => {
            const full = nameOf(l.agentId);
            const short = full.split(/\s+/)[0] || "—";
            return (
              <div key={l.runId + ":" + l.seq + ":" + (l.at || "")} className="grid grid-cols-[4.7rem_4.6rem_minmax(0,1fr)] gap-x-2 min-w-0">
                <span className="text-white/35 tabular-nums">{timeKyiv(l.at)}</span>
                <span className="truncate" title={full} style={{ color: statusColor(runs.find((r) => r.id === l.runId)?.status) }}>{short}</span>
                <span className={tone(l) + " whitespace-pre-wrap break-words"}>{l.message}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

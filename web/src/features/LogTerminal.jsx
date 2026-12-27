import React, { useEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { timeKyiv } from "../App.jsx";

const AGENT_PALETTE = ["#ff7a33", "#38bdf8", "#3ddc97", "#a78bfa", "#f5c542", "#f472b6", "#22d3ee", "#fb7185"];

export default function LogTerminal({ logs, agents, runs, height = "h-full", showAgent = true }) {
  const ref = useRef(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => { if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [logs, follow]);
  const colorOf = (agentId) => {
    const idx = agents.findIndex((a) => a.id === agentId);
    return AGENT_PALETTE[(idx < 0 ? 0 : idx) % AGENT_PALETTE.length];
  };
  const nameOf = (agentId) => agents.find((a) => a.id === agentId)?.name || "agent";
  return (
    <div className={"relative bg-black/50 border border-white/5 rounded-md " + height}>
      <div ref={ref} onScroll={(e) => { const el = e.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 30); }} className="absolute inset-0 overflow-auto scroll-thin px-2.5 py-2 mono text-[11px] leading-[1.55]">
        {logs.length === 0 && <div className="text-white/30">— no log events yet —</div>}
        {logs.map((l) => {
          const run = runs.find((r) => r.id === l.runId);
          const err = l.stream === "stderr" || l.level === "error";
          const full = nameOf(l.agentId);
          const short = full.replace(/^Multimodal\s*/i, "MM ");
          return (
            <div key={l.runId + ":" + l.seq} className={showAgent ? "grid grid-cols-[4.7rem_5rem_3.2rem_minmax(0,1fr)] gap-x-2 min-w-0" : "grid grid-cols-[4.7rem_minmax(0,1fr)] gap-x-2 min-w-0"}>
              <span className="text-white/35 tabular-nums">{timeKyiv(l.at)}</span>
              {showAgent && <span className="truncate" title={full} style={{ color: colorOf(l.agentId) }}>{short}</span>}
              {showAgent && <span className="text-white/30 truncate">{run?.issueIdentifier || ""}</span>}
              <span className={(err ? "text-red-300" : "text-white/75") + " whitespace-pre-wrap break-words min-w-0"}>{l.message}</span>
            </div>
          );
        })}
      </div>
      {!follow && <button type="button" onClick={() => setFollow(true)} className="absolute bottom-2 right-3 mono text-[10px] bg-accent text-black px-2 py-0.5 rounded inline-flex items-center gap-1">follow <ArrowDown size={14} strokeWidth={1.75} /></button>}
    </div>
  );
}

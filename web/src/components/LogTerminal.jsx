import React, { useEffect, useRef, useState } from "react";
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
    <div className={"relative bg-black/50 border border-white/5 rounded-xl " + height}>
      <div ref={ref} onScroll={(e) => { const el = e.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 30); }} className="absolute inset-0 overflow-y-auto scroll-thin p-3 mono text-[11px] leading-[1.55]">
        {logs.length === 0 && <div className="text-white/30">— no log events yet —</div>}
        {logs.map((l) => {
          const run = runs.find((r) => r.id === l.runId);
          const err = l.stream === "stderr" || l.level === "error";
          return (
            <div key={l.runId + ":" + l.seq} className="flex gap-2 whitespace-pre-wrap break-words">
              <span className="text-white/25 shrink-0">{timeKyiv(l.at)}</span>
              {showAgent && <span className="shrink-0" style={{ color: colorOf(l.agentId) }}>{nameOf(l.agentId).replace(/^Multimodal\s*/i, "MM ") }</span>}
              {run?.issueIdentifier && <span className="text-white/30 shrink-0">{run.issueIdentifier}</span>}
              <span className={err ? "text-red-300" : "text-white/75"}>{l.message}</span>
            </div>
          );
        })}
      </div>
      {!follow && <button onClick={() => setFollow(true)} className="absolute bottom-2 right-3 mono text-[10px] bg-accent text-black px-2 py-0.5 rounded">follow ↓</button>}
    </div>
  );
}

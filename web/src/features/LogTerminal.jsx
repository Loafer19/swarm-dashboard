import React, { useEffect, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { timeKyiv } from "../App.jsx";

export default function LogTerminal({ logs, agents, runs, height = "h-full", showAgent = true }) {
  const ref = useRef(null);
  const [follow, setFollow] = useState(true);
  useEffect(() => { if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [logs, follow]);
  const toneOf = (agentId) => {
    const idx = agents.findIndex((a) => a.id === agentId);
    return "log-agent-" + ((idx < 0 ? 0 : idx) % 8);
  };
  const nameOf = (agentId) => agents.find((a) => a.id === agentId)?.name || "agent";
  return (
    <div className={"log-panel relative " + height}>
      <div ref={ref} onScroll={(e) => { const el = e.currentTarget; setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 30); }} className="absolute inset-0 overflow-auto scroll-thin log-stream mono">
        {logs.length === 0 && <div className="ui-state" role="status">No log events yet</div>}
        {logs.map((l) => {
          const run = runs.find((r) => r.id === l.runId);
          const err = l.stream === "stderr" || l.level === "error";
          const full = nameOf(l.agentId);
          const short = full.replace(/^Multimodal\s*/i, "MM ");
          return (
            <div key={l.runId + ":" + l.seq} className={showAgent ? "grid grid-cols-[4.7rem_5rem_3.2rem_minmax(0,1fr)] gap-x-2 min-w-0" : "grid grid-cols-[4.7rem_minmax(0,1fr)] gap-x-2 min-w-0"}>
              <span className="log-meta tabular-nums">{timeKyiv(l.at)}</span>
              {showAgent && <span className={"truncate " + toneOf(l.agentId)} title={full}>{short}</span>}
              {showAgent && <span className="log-meta truncate">{run?.issueIdentifier || ""}</span>}
              <span className={(err ? "status-failed" : "log-line") + " whitespace-pre-wrap break-words min-w-0"}>{l.message}</span>
            </div>
          );
        })}
      </div>
      {!follow && <button type="button" onClick={() => setFollow(true)} className="graph-tool log-follow">Follow <ArrowDown size={14} strokeWidth={1.75} /></button>}
    </div>
  );
}

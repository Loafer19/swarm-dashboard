import React, { useEffect, useMemo, useRef, useState } from "react";
import { Radio } from "lucide-react";
import { api } from "../api.js";
import LiveConsole from "./LiveConsole.jsx";

const STEP_ACTIVE = new Set(["running", "starting"]);

function consoleStatus(stepStatus, paperclipStatus) {
  if (paperclipStatus) return paperclipStatus;
  if (STEP_ACTIVE.has(stepStatus)) return "running";
  if (stepStatus === "done") return "succeeded";
  if (stepStatus === "failed" || stepStatus === "rejected") return "failed";
  if (stepStatus === "stopped") return "cancelled";
  if (stepStatus === "waiting_approval" || stepStatus === "pending" || stepStatus === "skipped") return "queued";
  return stepStatus || "queued";
}

// Inline Activity / Raw logs panel for one step of a playbook run.
// Reuses the Agent Console's LiveConsole (ActivityStream + Results + Activity | Raw logs toggle).
export default function StepActivity({ run, stepIndex, agents, runs }) {
  const step = run?.steps?.[stepIndex] || null;
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const key = run && step ? run.id + ":" + stepIndex : null;
  const keyRef = useRef(null);

  const live = Boolean(step && (STEP_ACTIVE.has(step.status) || step.status === "waiting_approval" || (run && ["running", "waiting_approval"].includes(run.status) && !step.startedAt)));
  const logCount = step?.logCount;

  useEffect(() => {
    if (!key) return undefined;
    let cancelled = false;
    if (keyRef.current !== key) { keyRef.current = key; setData(null); setError(null); }
    const load = async () => {
      try {
        const d = await api("/api/playbook-runs/" + encodeURIComponent(run.id) + "/steps/" + stepIndex + "/logs");
        if (!cancelled) { setData(d); setError(null); }
      } catch (e) {
        if (!cancelled) setError(e.message);
      }
    };
    load();
    const t = live ? setInterval(load, 1500) : null;
    return () => { cancelled = true; if (t) clearInterval(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, live, step?.status, logCount]);

  // Live Paperclip mode: also pick up pushed log lines for this step's run over the dashboard socket.
  const pcRunId = data?.mode === "paperclip" ? data?.step?.runId : null;
  useEffect(() => {
    if (!pcRunId) return undefined;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    let closed = false;
    let ws;
    try { ws = new WebSocket(proto + "://" + location.host + "/ws"); } catch { return undefined; }
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (closed || m.type !== "logs" || !Array.isArray(m.logs)) return;
      const add = m.logs.filter((l) => l.runId === pcRunId);
      if (!add.length) return;
      setData((prev) => {
        if (!prev || prev.step?.runId !== pcRunId) return prev;
        const seen = new Set((prev.logs || []).map((l) => l.runId + ":" + l.seq));
        const fresh = add.filter((l) => !seen.has(l.runId + ":" + l.seq));
        return fresh.length ? { ...prev, logs: [...(prev.logs || []), ...fresh] } : prev;
      });
    };
    return () => { closed = true; try { ws.close(); } catch {} };
  }, [pcRunId]);

  const logs = data?.logs || [];
  const focusRun = useMemo(() => {
    if (!step) return null;
    if (data?.paperclipRun) return data.paperclipRun;
    return {
      id: data?.step?.runId || (run.id + ":" + stepIndex),
      status: consoleStatus(step.status),
      issueIdentifier: step.issueIdentifier || null,
      inputTokens: step.tokens || 0,
      outputTokens: 0,
      costCents: step.costUsd != null ? Math.round(step.costUsd * 10000) / 100 : null,
      startedAt: step.startedAt || null,
      finishedAt: step.finishedAt || null,
    };
  }, [data, step, run?.id, stepIndex]);

  if (!step) return null;
  const agentLabel = step.agentName || data?.step?.agentName || "auto agent";

  return (
    <div className="pb-step-activity" data-step-activity={stepIndex}>
      <div className="pb-section-head pb-activity-head">
        <span className="mono text-[10px] tracking-[0.2em] text-white/60 inline-flex items-center gap-1.5 min-w-0">
          <Radio size={12} strokeWidth={1.75} className="text-accent shrink-0" />
          <span className="truncate">STEP ACTIVITY · {stepIndex + 1}. {step.label}</span>
        </span>
        <span className="mono text-[10px] text-white/45 truncate min-w-0">
          {agentLabel}{step.issueIdentifier ? " · " + step.issueIdentifier : ""}{live && STEP_ACTIVE.has(step.status) ? " · live" : ""}
        </span>
      </div>
      {error && <div className="pb-error mono">{error}</div>}
      {data?.note && !logs.length && <div className="pb-activity-note mono">{data.note}</div>}
      <div className="pb-activity-console">
        <LiveConsole key={key} tall logs={logs} agents={agents || []} runs={runs || []} focus={{ run: focusRun }} />
      </div>
    </div>
  );
}

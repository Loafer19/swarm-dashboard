import React, { useEffect, useMemo, useRef, useState } from "react";
import { Radio } from "lucide-react";
import { api } from "../api.js";
import LiveLog from "./liveLog/LiveLog.jsx";

const STEP_ACTIVE = new Set(["running", "waiting_approval", "queued", "starting"]);

function consoleStatus(status) {
  if (status === "done") return "succeeded";
  if (status === "waiting_approval") return "running";
  return status || "queued";
}

function resolveStep(run, stepIndex, stepId) {
  const steps = run?.steps || [];
  if (stepId) {
    const i = steps.findIndex((s) => s.id === stepId);
    if (i >= 0) return { step: steps[i], index: i, ref: steps[i].id || String(i) };
  }
  const i = Number.isInteger(stepIndex) && stepIndex >= 0 && stepIndex < steps.length ? stepIndex : -1;
  return i >= 0 ? { step: steps[i], index: i, ref: steps[i].id || String(i) } : { step: null, index: -1, ref: "" };
}

export default function StepActivity({ run, stepIndex, stepId }) {
  const resolved = resolveStep(run, stepIndex, stepId);
  const step = resolved.step;
  const key = run && resolved.ref ? run.id + ":" + resolved.ref : "";
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [live, setLive] = useState(false);
  const seqRef = useRef(-1);

  const pcRunId = data?.paperclipRun?.id || null;
  const isActive = Boolean(step && (STEP_ACTIVE.has(step.status) || STEP_ACTIVE.has(run?.status)));

  useEffect(() => {
    if (!run?.id || !resolved.ref) { setData(null); setError(null); return; }
    let cancelled = false;
    setError(null);
    seqRef.current = -1;
    const load = () => api("/api/playbook-runs/" + encodeURIComponent(run.id) + "/steps/" + encodeURIComponent(resolved.ref) + "/logs")
      .then((d) => {
        if (cancelled) return;
        setData(d);
        const maxSeq = (d.logs || []).reduce((m, l) => Math.max(m, Number.isFinite(l.seq) ? l.seq : -1), -1);
        seqRef.current = maxSeq;
      })
      .catch((e) => { if (!cancelled) setError(e.message || "Failed to load step logs"); });
    load();
    if (!isActive) return () => { cancelled = true; };
    const t = setInterval(load, 2500);
    return () => { cancelled = true; clearInterval(t); };
  }, [run?.id, resolved.ref, step?.status, step?.runId, isActive]);

  useEffect(() => {
    if (!pcRunId) { setLive(false); return; }
    let ws;
    let alive = true;
    try {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(proto + "//" + location.host + "/ws");
      ws.onopen = () => { if (alive) setLive(true); };
      ws.onclose = () => { if (alive) setLive(false); };
      ws.onerror = () => { if (alive) setLive(false); };
      ws.onmessage = (ev) => {
        if (!alive) return;
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type !== "log" || !msg.line || msg.line.runId !== pcRunId) return;
        const line = msg.line;
        if (Number.isFinite(line.seq) && line.seq <= seqRef.current) return;
        if (Number.isFinite(line.seq)) seqRef.current = line.seq;
        setData((prev) => {
          if (!prev) return prev;
          const prevLogs = prev.logs || [];
          if (prevLogs.some((l) => l.id === line.id)) return prev;
          return { ...prev, logs: [...prevLogs, line].slice(-800) };
        });
      };
    } catch { setLive(false); }
    return () => { alive = false; try { ws && ws.close(); } catch {} };
  }, [pcRunId]);

  const logs = data?.logs || [];
  const focusRun = useMemo(() => {
    if (!step) return null;
    if (data?.paperclipRun) return data.paperclipRun;
    return {
      id: data?.step?.runId || (run.id + ":" + resolved.ref),
      status: consoleStatus(step.status),
      issueIdentifier: step.issueIdentifier || null,
      inputTokens: step.tokens || run.tokens || 0,
      outputTokens: 0,
      costCents: step.costUsd != null && step.costUsd > 0
        ? Math.round(step.costUsd * 10000) / 100
        : run.costUsd != null && run.costUsd > 0
          ? Math.round(run.costUsd * 10000) / 100
          : null,
      startedAt: step.startedAt || null,
      finishedAt: step.finishedAt || null,
    };
  }, [data, step, run?.id, resolved.ref]);

  if (!step) return null;
  const agentLabel = step.agentName || data?.step?.agentName || "auto agent";

  return (
    <div className="pb-step-activity" data-step-activity={resolved.ref}>
      <div className="pb-section-head pb-activity-head">
        <span className="mono text-[10px] tracking-[0.2em] text-white/60 inline-flex items-center gap-1.5 min-w-0">
          <Radio size={12} strokeWidth={1.75} className="text-accent shrink-0" />
          <span className="truncate">STEP ACTIVITY · {resolved.index + 1}. {step.label}</span>
        </span>
        <span className="mono text-[10px] text-white/45 truncate min-w-0">
          {agentLabel}{step.issueIdentifier ? " · " + step.issueIdentifier : ""}{step.branch ? " · " + step.branch : ""}{live && STEP_ACTIVE.has(step.status) ? " · live" : ""}
        </span>
      </div>
      {error && <div className="pb-error mono">{error}</div>}
      {data?.note && !logs.length && <div className="pb-activity-note mono">{data.note}</div>}
      <div className="pb-activity-console">
        <LiveLog key={key} tall showRunHeader logs={logs} run={focusRun} />
      </div>
    </div>
  );
}

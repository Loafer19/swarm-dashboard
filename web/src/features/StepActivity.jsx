import React, { useEffect, useMemo, useRef, useState } from "react";
import { Radio } from "lucide-react";
import { api } from "../api.js";
import LiveConsole from "./LiveConsole.jsx";
import { isWsLive, onWsMessage } from "../wsBus.js";

const STEP_ACTIVE = new Set(["running", "starting"]);
const STEP_QUEUED = new Set(["waiting_approval", "waiting_gate", "pending", "skipped"]);

function consoleStatus(stepStatus, paperclipStatus) {
  if (paperclipStatus) return paperclipStatus;
  if (STEP_ACTIVE.has(stepStatus)) return "running";
  if (stepStatus === "done" || stepStatus === "succeeded") return "succeeded";
  if (stepStatus === "failed" || stepStatus === "rejected") return "failed";
  if (stepStatus === "stopped" || stepStatus === "cancelled") return "cancelled";
  if (STEP_QUEUED.has(stepStatus)) return "queued";
  return stepStatus || "queued";
}

// Inline Activity / Raw logs panel for one step of a playbook run.
// Reuses the Agent Console's LiveConsole (ActivityStream + Results + Activity | Raw logs toggle).
function resolveStep(run, stepIndex, stepId) {
  const steps = run?.steps || [];
  if (stepId != null && stepId !== "") {
    const i = steps.findIndex((s, idx) => {
      const id = s.id || s.stepId || ("step-" + (idx + 1));
      return id === stepId || s.stepId === stepId;
    });
    if (i >= 0) return { index: i, step: steps[i], ref: steps[i].id || steps[i].stepId || String(i) };
  }
  const i = Number(stepIndex);
  if (Number.isInteger(i) && i >= 0 && steps[i]) return { index: i, step: steps[i], ref: steps[i].id || steps[i].stepId || String(i) };
  return { index: -1, step: null, ref: null };
}

export default function StepActivity({ run, stepIndex, stepId, agents, runs }) {
  const resolved = useMemo(() => resolveStep(run, stepIndex, stepId), [run, stepIndex, stepId]);
  const step = resolved.step;
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const key = run && step ? run.id + ":" + resolved.ref : null;
  const keyRef = useRef(null);

  const live = Boolean(step && (STEP_ACTIVE.has(step.status) || step.status === "waiting_approval" || step.status === "waiting_gate" || (run && ["running", "waiting_approval", "waiting_gate"].includes(run.status) && !step.startedAt)));
  const logCount = step?.logCount;

  useEffect(() => {
    if (!key) return undefined;
    let cancelled = false;
    if (keyRef.current !== key) { keyRef.current = key; setData(null); setError(null); }
    const load = async () => {
      try {
        const d = await api("/api/playbook-runs/" + encodeURIComponent(run.id) + "/steps/" + encodeURIComponent(resolved.ref) + "/logs");
        if (!cancelled) { setData(d); setError(null); }
      } catch (e) {
        if (!cancelled) setError(e.message);
      }
    };
    load();
    // Live step logs: refresh when the socket pushes log lines or the run changes;
    // poll at 1.5 s only while the socket is down.
    const t = live ? setInterval(() => { if (!isWsLive()) load(); }, 1500) : null;
    let deb = null;
    const offLive = live ? onWsMessage((m) => {
      const hit = m?.type === "logs" || m?.type === "playbook_run" || m?.type === "state" || m?.type === "sync_reset";
      if (!hit || deb) return;
      deb = setTimeout(() => { deb = null; load(); }, 500);
    }) : null;
    return () => { cancelled = true; if (t) clearInterval(t); if (offLive) offLive(); if (deb) clearTimeout(deb); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, live, step?.status, logCount]);

  // Live Paperclip mode: also pick up pushed log lines for this step's run over the dashboard socket.
  const pcRunId = data?.mode === "paperclip" ? data?.step?.runId : null;
  useEffect(() => {
    if (!pcRunId) return undefined;
    let closed = false;
    const off = onWsMessage((m) => {
      if (closed || m.type !== "logs" || !Array.isArray(m.logs)) return;
      const add = m.logs.filter((l) => l.runId === pcRunId);
      if (!add.length) return;
      setData((prev) => {
        if (!prev || prev.step?.runId !== pcRunId) return prev;
        const seen = new Set((prev.logs || []).map((l) => l.runId + ":" + l.seq));
        const fresh = add.filter((l) => !seen.has(l.runId + ":" + l.seq));
        return fresh.length ? { ...prev, logs: [...(prev.logs || []), ...fresh] } : prev;
      });
    });
    return () => { closed = true; off(); };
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
        <LiveConsole key={key} tall logs={logs} agents={agents || []} runs={runs || []} focus={{ run: focusRun }} />
      </div>
    </div>
  );
}

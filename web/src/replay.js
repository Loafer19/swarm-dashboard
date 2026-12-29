import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.js";
import { isWsLive, onWsMessage } from "./wsBus.js";
import { scoreAgents } from "./heatmap.js";

const ACTIVE = new Set(["running", "queued", "starting"]);
const QUANT = 5 * 60 * 1000;
const RATE = 10 * 60 * 1000;

function statusAt(agentId, runs, t) {
  let covering = null;
  let latest = null;
  for (const run of runs) {
    if (run.agentId !== agentId) continue;
    const start = new Date(run.startedAt || run.createdAt || 0).getTime();
    if (!Number.isFinite(start)) continue;
    const end = run.finishedAt ? new Date(run.finishedAt).getTime() : (ACTIVE.has(run.status) ? Date.now() : new Date(run.lastOutputAt || start).getTime());
    if (start <= t && t < end) covering = run;
    if (run.finishedAt) {
      const finished = new Date(run.finishedAt).getTime();
      if (finished <= t && (!latest || finished > new Date(latest.finishedAt).getTime())) latest = run;
    }
  }
  if (covering) {
    if (covering.status === "failed") return "error";
    if (covering.status === "cancelled") return "idle";
    if (covering.status === "queued" || covering.status === "starting") return covering.status;
    return "running";
  }
  if (latest && latest.status === "failed" && t - new Date(latest.finishedAt).getTime() < 45 * 60000) return "error";
  return "idle";
}

export function projectAt(live, history, t) {
  const runs = history?.runs?.length ? history.runs : (live.runs || []);
  const handoffs = (history?.handoffs || live.handoffs || []).filter((h) => Math.abs(new Date(h.at || 0).getTime() - t) <= 20 * 60000);
  const agents = (live.agents || []).map((agent) => {
    const status = statusAt(agent.id, runs, t);
    const covering = runs.find((run) => {
      if (run.agentId !== agent.id) return false;
      const start = new Date(run.startedAt || run.createdAt || 0).getTime();
      const end = run.finishedAt ? new Date(run.finishedAt).getTime() : Date.now();
      return start <= t && t < end;
    });
    const issue = covering?.issueId ? (live.issues || []).find((i) => i.id === covering.issueId) : null;
    return {
      ...agent,
      status,
      rawStatus: status,
      stuck: false,
      activeRunId: status === "running" || status === "queued" ? (covering?.id || null) : null,
      currentIssue: issue ? { id: issue.id, identifier: issue.identifier || covering?.issueIdentifier, title: issue.title, status: issue.status, projectId: issue.projectId } : (status === "idle" ? null : agent.currentIssue),
    };
  });
  const draft = { ...live, agents, runs, handoffs, replayAt: new Date(t).toISOString() };
  const scored = scoreAgents(draft, { at: t, costs: history?.costs || null });
  draft.agents = agents.map((agent) => ({ ...agent, ...(scored.get(agent.id) || {}) }));
  draft._heatDecorated = true;
  return draft;
}

export function useGraphReplay(live) {
  const [mode, setMode] = useState("live");
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [time, setTime] = useState(() => Date.now());
  const [history, setHistory] = useState(null);
  const timeRef = useRef(Date.now());
  const bucketRef = useRef(0);
  const paintRef = useRef(0);
  const span = 24 * 3600000;

  useEffect(() => {
    let stop = false;
    const pull = () => api("/api/history?hours=24").then((h) => { if (!stop) setHistory(h); }).catch(() => {});
    pull();
    const id = setInterval(() => { if (!isWsLive()) pull(); }, 20000);
    let deb = null;
    const off = onWsMessage((m) => {
      if (!["state", "mission", "playbook_run", "sync_reset"].includes(m?.type) || deb) return;
      deb = setTimeout(() => { deb = null; pull(); }, 2000);
    });
    return () => { stop = true; clearInterval(id); off(); if (deb) clearTimeout(deb); };
  }, [live?.company?.id, live?.mode]);

  useEffect(() => {
    if (mode !== "replay" || !playing) return;
    let raf;
    let last = performance.now();
    const loop = (now) => {
      const dt = Math.min(100, now - last);
      last = now;
      timeRef.current = Math.min(Date.now(), timeRef.current + dt * speed * (RATE / 1000));
      if (timeRef.current >= Date.now() - 1500) {
        setPlaying(false);
        setMode("live");
        setTime(Date.now());
        return;
      }
      const nextBucket = Math.floor(timeRef.current / QUANT);
      if (nextBucket !== bucketRef.current || now - paintRef.current > 140) {
        bucketRef.current = nextBucket;
        paintRef.current = now;
        setTime(timeRef.current);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, mode]);

  const bucket = mode === "replay" ? Math.floor(time / QUANT) * QUANT : 0;
  const displayState = useMemo(() => {
    if (mode !== "replay" || !live) return null;
    return projectAt(live, history, bucket);
  }, [mode, live, history, bucket]);

  const goLive = () => {
    setPlaying(false);
    setMode("live");
    const now = Date.now();
    timeRef.current = now;
    setTime(now);
  };
  const scrub = (next) => {
    const t = Math.max(Date.now() - span, Math.min(Date.now(), next));
    timeRef.current = t;
    setTime(t);
    setPlaying(false);
    setMode(t >= Date.now() - 2000 ? "live" : "replay");
  };
  const play = () => {
    if (mode === "live" || timeRef.current >= Date.now() - 2000) {
      timeRef.current = Date.now() - span;
      setTime(timeRef.current);
    }
    setMode("replay");
    setPlaying(true);
  };

  return {
    mode,
    playing,
    speed,
    setSpeed,
    time: mode === "live" ? Date.now() : time,
    span,
    displayState,
    goLive,
    scrub,
    play,
    pause: () => setPlaying(false),
  };
}

import React from "react";

const TONES = new Set(["running", "waiting", "done", "failed", "stopped"]);

const STATUS_TONE = {
  running: "running",
  in_progress: "running",
  queued: "waiting",
  pending_approval: "waiting",
  timed_out: "waiting",
  stuck: "waiting",
  todo: "waiting",
  backlog: "waiting",
  in_review: "waiting",
  blocked: "waiting",
  review: "waiting",
  idle: "done",
  active: "done",
  succeeded: "done",
  done: "done",
  error: "failed",
  failed: "failed",
  paused: "stopped",
  cancelled: "stopped",
  terminated: "stopped",
  stopped: "stopped",
};

const TONE_VAR = {
  running: "--status-running",
  waiting: "--status-warn",
  done: "--status-idle",
  failed: "--status-error",
  stopped: "--status-stopped",
};

const toneColorCache = new Map();

export function statusTone(status) {
  if (TONES.has(status)) return status;
  return STATUS_TONE[status] || "stopped";
}

export function statusToneColor(status) {
  if (typeof document === "undefined") return null;
  const tone = statusTone(status);
  const theme = document.documentElement.dataset.theme || "";
  const key = theme + ":" + tone;
  const cached = toneColorCache.get(key);
  if (cached) return cached;
  const value = getComputedStyle(document.documentElement).getPropertyValue(TONE_VAR[tone]).trim();
  if (!value) return null;
  toneColorCache.set(key, value);
  return value;
}

export function Badge({ variant = "paused", dot = false, pulse = false, className = "", style, children, ...rest }) {
  const tone = statusTone(variant);
  return (
    <span className={"ui-badge ui-badge-" + tone + (className ? " " + className : "")} style={style} {...rest}>
      {dot && <span className={"ui-badge-dot" + (pulse ? " pulse" : "")} />}
      {children}
    </span>
  );
}

import React from "react";

const VARIANTS = ["running", "idle", "stuck", "error", "paused"];

export function Badge({ variant = "paused", dot = false, pulse = false, className = "", style, children }) {
  const name = VARIANTS.includes(variant) ? variant : "paused";
  return (
    <span className={"ui-badge ui-badge-" + name + (className ? " " + className : "")} style={style}>
      {dot && <span className={"ui-badge-dot" + (pulse ? " pulse" : "")} />}
      {children}
    </span>
  );
}

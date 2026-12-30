import React, { useEffect, useState } from "react";
import { api } from "../api.js";

const CI_TEXT = { passing: "CI passing", failing: "CI failing", pending: "CI pending", none: "no CI checks", unknown: "CI unknown" };

// PR check status for a mission waiting for approval, plus the project's gate mode.
export function useCiGate(missionId, enabled = true) {
  const [gate, setGate] = useState(null);
  useEffect(() => {
    if (!missionId || !enabled) { setGate(null); return undefined; }
    let cancelled = false;
    const load = () => api("/api/missions/" + encodeURIComponent(missionId) + "/ci-gate")
      .then((g) => { if (!cancelled) setGate(g); })
      .catch(() => {});
    load();
    const t = setInterval(load, 60000);
    return () => { cancelled = true; clearInterval(t); };
  }, [missionId, enabled]);
  return gate;
}

export function ciGateBlocks(gate) {
  return Boolean(gate && gate.blocked);
}

export function CiGateBadge({ gate, compact = false }) {
  if (!gate || gate.mode === "off" || !(gate.prs || []).length) return null;
  const risky = gate.ci === "failing" || gate.ci === "pending";
  const note = !risky ? "" : gate.blocked ? "Approve blocked by project CI gate" : gate.warn ? "Checks not green — approve anyway?" : "";
  return (
    <div className="ci-gate" data-ci-gate={gate.ci} data-ci-gate-mode={gate.mode}>
      <span className={"ci-gate-chip ci-gate-" + gate.ci}>{CI_TEXT[gate.ci] || gate.ci}</span>
      {gate.prs.map((p) => (
        <a key={p.url} href={p.url} target="_blank" rel="noopener noreferrer" className={"mono text-[10px] ci-gate-" + p.ci} title={p.url + " · " + p.state + " · " + (CI_TEXT[p.ci] || p.ci)}>
          #{(p.url.match(/\/pull\/(\d+)/) || [])[1] || "PR"}{compact ? "" : " " + (p.state === "merged" || p.state === "closed" ? p.state : p.ci)}
        </a>
      ))}
      {note && <span className={"ci-gate-note mono text-[10px] ci-gate-" + gate.ci}>· {note}</span>}
      {!risky && !compact && <span className="ci-gate-note mono text-[10px]">· gate {gate.mode}</span>}
    </div>
  );
}

import React, { useEffect, useState } from "react";
import { api } from "../api.js";

// Real GitHub state for pull requests linked from missions (merged/open/closed/draft + CI).
export function usePullStates(urls) {
  const key = [...new Set((urls || []).filter(Boolean))].sort().join(",");
  const [states, setStates] = useState({});
  useEffect(() => {
    if (!key) return undefined;
    let cancelled = false;
    const load = () => api("/api/github/pulls?urls=" + encodeURIComponent(key))
      .then((r) => { if (!cancelled) setStates(r.pulls || {}); })
      .catch(() => {});
    load();
    const t = setInterval(load, 5 * 60000);
    return () => { cancelled = true; clearInterval(t); };
  }, [key]);
  return states;
}

const CI_LABEL = { passing: "CI passing", failing: "CI failing", pending: "CI pending", none: "no CI checks", unknown: "" };

export function PullStateBadge({ info, fallback = "" }) {
  const state = info?.state || "unknown";
  const label = state === "unknown" ? (info ? "unknown" : "checking…") : state;
  return (
    <span className="inline-flex items-center gap-1.5" data-pr-state={state} title={info?.error || (fallback ? "Mission: " + fallback : undefined)}>
      <span className={"pr-state mono pr-state-" + state}>{label}</span>
      {info?.ci && CI_LABEL[info.ci] && <span className={"mono text-[10px] pr-ci-" + info.ci}>{CI_LABEL[info.ci]}</span>}
    </span>
  );
}

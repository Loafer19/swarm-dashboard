import React, { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, ShieldCheck } from "lucide-react";
import { api } from "../api.js";
import { fmtNum } from "../App.jsx";
import { isWsLive, onWsMessage } from "../wsBus.js";
import { Select } from "../ui/index.js";
import { LoadError } from "../ui/LoadError.jsx";

const RANGES = [["7d", "7d"], ["30d", "30d"], ["all", "All"]];

export function fmtDuration(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return "—";
  const s = Math.round(Number(ms) / 1000);
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 48) return h + "h " + (m % 60) + "m";
  return Math.floor(h / 24) + "d " + (h % 24) + "h";
}

export function fmtPct(v) {
  return v == null ? "—" : Math.round(Number(v) * 100) + "%";
}

function fmtUsd(v) {
  const n = Number(v || 0);
  if (!n) return "$0";
  return "$" + (n < 1 ? n.toFixed(3) : n.toFixed(2));
}

function rateTone(v) {
  if (v == null) return "q-muted";
  if (v >= 0.8) return "q-good";
  if (v >= 0.5) return "q-mid";
  return "q-bad";
}

// Stacked daily bars: done (green) over failed (red). Points are [done, failed] per day.
function Spark({ points, height = 22, width = 84, title }) {
  const pts = points || [];
  if (!pts.length) return <span className="q-muted mono text-[10px]">—</span>;
  const max = Math.max(1, ...pts.map(([d, f]) => d + f));
  const bw = width / pts.length;
  return (
    <svg className="q-spark" width={width} height={height} viewBox={"0 0 " + width + " " + height} role="img" aria-label={title || "trend"}>
      {title && <title>{title}</title>}
      {pts.map(([d, f], i) => {
        const dh = (d / max) * (height - 2);
        const fh = (f / max) * (height - 2);
        const x = i * bw + bw * 0.15;
        const w = Math.max(1, bw * 0.7);
        return (
          <g key={i}>
            {d + f === 0 && <rect x={x} y={height - 1.5} width={w} height={1.5} className="q-spark-empty" />}
            {f > 0 && <rect x={x} y={height - fh} width={w} height={fh} className="q-spark-fail" rx={0.5} />}
            {d > 0 && <rect x={x} y={height - fh - dh} width={w} height={dh} className="q-spark-done" rx={0.5} />}
          </g>
        );
      })}
    </svg>
  );
}

function RateBar({ value, invert = false }) {
  const pct = value == null ? 0 : Math.round(value * 100);
  const tone = invert ? (value == null ? "q-muted" : value <= 0.2 ? "q-good" : value <= 0.5 ? "q-mid" : "q-bad") : rateTone(value);
  return (
    <span className="q-rate">
      <span className="q-rate-track"><span className={"q-rate-fill " + tone} style={{ width: pct + "%" }} /></span>
      <span className={"mono text-[11px] tabular-nums " + tone}>{fmtPct(value)}</span>
    </span>
  );
}

function Kpi({ label, value, hint, tone }) {
  return (
    <div className="q-kpi">
      <div className="mono text-[10px] uppercase tracking-widest q-muted">{label}</div>
      <div className={"mono text-lg font-bold mt-0.5 tabular-nums " + (tone || "")}>{value}</div>
      {hint && <div className="mono text-[10px] q-muted mt-0.5">{hint}</div>}
    </div>
  );
}

export default function QualityPanel() {
  const [range, setRange] = useState(() => { try { return localStorage.getItem("swarm.qualityRange") || "30d"; } catch { return "30d"; } });
  const [projectId, setProjectId] = useState("all");
  const [data, setData] = useState(null);
  const [projects, setProjects] = useState([]);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    const qs = new URLSearchParams({ range });
    if (projectId !== "all") qs.set("projectId", projectId);
    api("/api/metrics?" + qs.toString())
      .then((d) => { setData(d); setErr(""); })
      .catch((e) => setErr(e.message || "Could not load metrics"))
      .finally(() => setLoading(false));
  }, [range, projectId]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { api("/api/projects").then((p) => setProjects(p.projects || [])).catch(() => {}); }, []);
  useEffect(() => {
    let timer = null;
    const off = onWsMessage((m) => {
      const missionReplay = m?.type === "sync_replay" && m.entity === "mission";
      if (!["mission", "mission_deleted", "missions_cleared", "sync_reset"].includes(m?.type) && !missionReplay) return;
      if (timer) return;
      timer = setTimeout(() => { timer = null; load(); }, 1500);
    });
    const poll = setInterval(() => { if (!isWsLive()) load(); }, 60000);
    return () => { off(); if (timer) clearTimeout(timer); clearInterval(poll); };
  }, [load]);

  const pickRange = (r) => { setRange(r); try { localStorage.setItem("swarm.qualityRange", r); } catch {} };
  const t = data?.totals;
  const trendPoints = useMemo(() => (data?.trend || []).map((d) => [d.done, d.failed]), [data]);
  const spendShown = Number(t?.costUsd || 0) > 0;
  const projectOptions = [{ value: "all", label: "All projects" }, ...projects.map((p) => ({ value: p.id, label: p.name })), { value: "none", label: "No project" }];

  return (
    <section className="glass p-3 sm:p-4 min-w-0" data-quality-panel="1">
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 inline-flex items-center gap-1.5"><ShieldCheck size={14} strokeWidth={1.75} /> Agents quality</div>
        <div className="flex flex-wrap items-center gap-2 ml-auto">
          <div className="glass p-0.5 flex" role="group" aria-label="Metrics range">
            {RANGES.map(([id, label]) => (
              <button key={id} type="button" onClick={() => pickRange(id)} aria-pressed={range === id} data-quality-range={id} className={"h-7 px-2.5 rounded mono text-[11px] " + (range === id ? "bg-accent text-black font-bold" : "text-white/60 hover:text-white")}>{label}</button>
            ))}
          </div>
          <div className="w-[160px]" data-quality-project="1">
            <Select ariaLabel="Project filter" value={projectId} onValueChange={setProjectId} options={projectOptions} />
          </div>
          <button type="button" onClick={load} className="h-7 w-7 grid place-items-center rounded text-white/60 hover:text-white" aria-label="Refresh metrics" title="Refresh">
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
          </button>
        </div>
      </div>

      {err && !data ? <LoadError compact title="quality metrics" message={err} onRetry={load} /> : !data ? (
        <div className="mono text-xs q-muted py-4">Loading metrics…</div>
      ) : (
        <>
          <div className="q-kpis" data-quality-kpis="1">
            <Kpi label="Missions" value={fmtNum(t.tasks)} hint={t.done + " done · " + t.failed + " failed" + (t.active ? " · " + t.active + " active" : "")} />
            <Kpi label="Success rate" value={fmtPct(t.successRate)} tone={rateTone(t.successRate)} hint="done / finished" />
            <Kpi label="Review changes" value={fmtPct(t.reviewChangesRate)} tone={t.reviewChangesRate == null ? "" : t.reviewChangesRate > 0.5 ? "q-bad" : ""} hint={t.reviewChanges + " of " + t.reviews + " reviews"} />
            <Kpi label="PRs merged" value={t.prsMerged + " / " + t.prsOpened} hint={data.github === "cached" ? "GitHub state" : "GitHub not checked"} />
            <Kpi label="Avg duration" value={fmtDuration(t.avgDurationMs)} hint="per mission" />
            <Kpi label={spendShown ? "Cost / mission" : "Tokens / mission"} value={spendShown ? fmtUsd(t.costPerTask) : fmtNum(t.tokensPerTask || 0)} hint={spendShown ? fmtNum(t.tokensPerTask || 0) + " tok" : "CLI subscription"} />
            <Kpi label="Retries · escalations" value={t.retries + " · " + t.escalations} hint={t.humanRejections ? t.humanRejections + " human rejections" : "supervisor retries"} />
            <div className="q-kpi q-kpi-trend">
              <div className="mono text-[10px] uppercase tracking-widest q-muted">Trend · {range === "all" ? "all time" : "last " + range}</div>
              <div className="mt-1"><Spark points={trendPoints} width={Math.max(84, Math.min(220, trendPoints.length * 7))} height={30} title="Missions done / failed per day" /></div>
              <div className="mono text-[10px] q-muted mt-0.5"><i className="q-dot q-spark-done" /> done <i className="q-dot q-spark-fail" /> failed</div>
            </div>
          </div>

          <div className="overflow-x-auto scroll-thin mt-3" data-quality-leaderboard="1">
            <table className="w-full min-w-[760px] text-left q-table">
              <thead>
                <tr className="mono text-[10px] uppercase tracking-wider text-white/40">
                  <th className="font-medium py-1.5 pr-2 w-8">#</th>
                  <th className="font-medium py-1.5 pr-3">Agent</th>
                  <th className="font-medium py-1.5 pr-3">Tasks</th>
                  <th className="font-medium py-1.5 pr-3">Done / failed</th>
                  <th className="font-medium py-1.5 pr-3">Success</th>
                  <th className="font-medium py-1.5 pr-3" title="Share of reviews of this agent's work that requested changes">Changes received</th>
                  <th className="font-medium py-1.5 pr-3" title="Reviewer verdicts issued by this agent">Reviews given</th>
                  <th className="font-medium py-1.5 pr-3">PRs merged</th>
                  <th className="font-medium py-1.5 pr-3">Avg time</th>
                  <th className="font-medium py-1.5 pr-3">{spendShown ? "$ / task" : "Tok / task"}</th>
                  <th className="font-medium py-1.5 pr-3">Retries</th>
                  <th className="font-medium py-1.5">Trend</th>
                </tr>
              </thead>
              <tbody>
                {data.agents.map((a, i) => (
                  <tr key={a.agentId || a.name} className="border-t border-white/[0.06] text-sm" data-quality-agent={a.agentId || a.name}>
                    <td className="py-2 pr-2 mono text-xs q-muted">{i + 1}</td>
                    <td className="py-2 pr-3">
                      <div className="font-medium truncate max-w-[170px]" title={a.name}>{a.name}</div>
                      <div className="mono text-[10px] q-muted">{(a.roles || []).join(" · ")}</div>
                    </td>
                    <td className="py-2 pr-3 mono text-xs tabular-nums">{a.tasks}</td>
                    <td className="py-2 pr-3 mono text-xs tabular-nums"><span className="q-good">{a.done}</span> / <span className={a.failed ? "q-bad" : "q-muted"}>{a.failed}</span></td>
                    <td className="py-2 pr-3"><RateBar value={a.successRate} /></td>
                    <td className="py-2 pr-3">{a.reviewed ? <span className="inline-flex items-center gap-1.5"><RateBar value={a.reviewedChangesRate} invert /><span className="mono text-[10px] q-muted">{a.reviewedChanges}/{a.reviewed}</span></span> : <span className="q-muted mono text-[11px]">—</span>}</td>
                    <td className="py-2 pr-3 mono text-xs tabular-nums">{a.reviews ? <span>{a.reviewChanges}/{a.reviews} <span className="q-muted">changes</span></span> : <span className="q-muted">—</span>}</td>
                    <td className="py-2 pr-3 mono text-xs tabular-nums">{a.prsOpened ? a.prsMerged + " / " + a.prsOpened : <span className="q-muted">—</span>}</td>
                    <td className="py-2 pr-3 mono text-xs tabular-nums">{fmtDuration(a.avgDurationMs)}</td>
                    <td className="py-2 pr-3 mono text-xs tabular-nums">{spendShown ? fmtUsd(a.costPerTask) : fmtNum(a.tokensPerTask || 0)}</td>
                    <td className="py-2 pr-3 mono text-xs tabular-nums">{a.retries}{a.escalations ? <span className="q-muted"> · {a.escalations} esc</span> : null}</td>
                    <td className="py-2"><Spark points={a.trend} title={a.name + ": tasks done / failed per active day"} /></td>
                  </tr>
                ))}
                {data.agents.length === 0 && <tr><td colSpan={12} className="py-3 text-sm q-muted">No agent tasks in this range.</td></tr>}
              </tbody>
            </table>
          </div>

          {projectId === "all" && data.projects.length > 0 && (
            <div className="mt-3" data-quality-projects="1">
              <div className="mono text-[10px] uppercase tracking-[0.22em] text-white/45 mb-1.5">Per project</div>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {data.projects.map((p) => (
                  <button key={p.projectId || "none"} type="button" className="q-proj text-left" onClick={() => setProjectId(p.projectId || "none")}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-sm truncate">{p.name}</span>
                      <span className={"mono text-xs tabular-nums " + rateTone(p.successRate)}>{fmtPct(p.successRate)}</span>
                    </div>
                    <div className="mono text-[10px] q-muted mt-0.5">
                      {p.tasks} missions · {p.done} done · {p.failed} failed · review changes {fmtPct(p.reviewChangesRate)} · PRs {p.prsMerged}/{p.prsOpened} · {fmtDuration(p.avgDurationMs)}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="mono text-[10px] q-muted mt-2">Reviewer verdicts are read from review reports. Stopped missions count as failed. Updated {new Date(data.generatedAt).toLocaleTimeString()}.</div>
        </>
      )}
    </section>
  );
}

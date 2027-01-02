import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { GitPullRequest, ScrollText, Send } from "lucide-react";
import { api, fetchRunPreview } from "../api.js";
import { pushToast } from "../toast.js";
import { isWsLive, onWsMessage } from "../wsBus.js";
import { Button, CopyButton, Input } from "../ui/index.js";
import LiveLog from "./liveLog/LiveLog.jsx";

const ACTIVE = new Set(["running", "queued", "starting", "stuck", "in_progress", "pending"]);
const TERMINAL = new Set(["succeeded", "completed", "done", "failed", "error", "cancelled", "stopped"]);

export function runIsActive(run) {
  if (!run) return false;
  const status = String(run.status || "").toLowerCase();
  if (ACTIVE.has(status)) return true;
  return Boolean(run.stuck) && !TERMINAL.has(status);
}

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function pickStr(...values) {
  for (const value of values) {
    if (nonEmpty(value)) return value;
  }
  for (const value of values) {
    if (typeof value === "string") return value;
  }
  return "";
}

export function readDiffStat(source) {
  if (source == null) return "";
  if (typeof source === "string") return source.trim() ? source : "";
  if (typeof source !== "object") return "";
  if (nonEmpty(source.diffStat)) return source.diffStat;
  const summary = source.diffSummary;
  if (typeof summary === "string") return summary.trim() ? summary : "";
  if (summary && typeof summary === "object" && nonEmpty(summary.diffStat)) return summary.diffStat;
  return "";
}

function summaryScore(summary) {
  if (!summary) return 0;
  if (typeof summary === "string") return summary.trim() ? 1 : 0;
  if (typeof summary !== "object") return 0;
  let score = 0;
  if (nonEmpty(summary.diffStat)) score += 2;
  if (Array.isArray(summary.changedFiles) && summary.changedFiles.length) score += 2;
  if (Number(summary.insertions) || Number(summary.deletions)) score += 1;
  return score;
}

function pickSummary(live, base) {
  return summaryScore(live) >= summaryScore(base) ? (live ?? base ?? null) : (base ?? live ?? null);
}

function readBranch(branch, summary) {
  if (nonEmpty(branch)) return branch.trim();
  if (summary && typeof summary === "object" && nonEmpty(summary.branch)) return summary.branch.trim();
  return "";
}

function readPr(prUrl) {
  if (typeof prUrl !== "string") return "";
  const text = prUrl.trim();
  return /^https?:\/\//i.test(text) ? text : "";
}

function prLabel(url) {
  const match = String(url || "").match(/\/pull\/(\d+)/i);
  return match ? "PR #" + match[1] : "Open PR";
}

function tailsFromLogs(logs) {
  const out = [];
  const err = [];
  for (const row of logs || []) {
    const text = row?.message == null ? "" : String(row.message);
    if (!text) continue;
    const stream = row.stream === "stderr" || row.type === "stderr" ? "stderr" : "stdout";
    (stream === "stderr" ? err : out).push(text);
  }
  return { stdoutTail: out.slice(-200).join("\n"), stderrTail: err.slice(-200).join("\n") };
}

export function diffAbsentReason(summaryOrOpts, statusArg) {
  let summary = summaryOrOpts;
  let status = statusArg;
  if (statusArg === undefined && summaryOrOpts && typeof summaryOrOpts === "object" && ("summary" in summaryOrOpts || "status" in summaryOrOpts)) {
    summary = summaryOrOpts.summary;
    status = summaryOrOpts.status;
  }
  if (summary && typeof summary === "object") {
    if (summary.cleanedUp || summary.worktreeRemoved || summary.removed) return "Worktree cleaned up";
    if (nonEmpty(summary.note)) return summary.note.trim();
  }
  const s = String(status || "").toLowerCase();
  if (ACTIVE.has(s)) return "No changes yet";
  if (TERMINAL.has(s)) return "No diff recorded";
  return "No diff yet";
}

function DiffView({ branch, prUrl, summary, stat, status }) {
  const files = summary && typeof summary === "object" && Array.isArray(summary.changedFiles) ? summary.changedFiles : [];
  const ins = summary && typeof summary === "object" ? Number(summary.insertions) : 0;
  const del = summary && typeof summary === "object" ? Number(summary.deletions) : 0;
  const hasCounts = Number.isFinite(ins) && Number.isFinite(del) && (ins > 0 || del > 0);
  const hasDiff = nonEmpty(stat) || files.length > 0 || hasCounts;
  const hasAnything = nonEmpty(branch) || nonEmpty(prUrl) || hasDiff;
  if (!hasAnything) {
    return <p className="live-run-empty" role="status">{diffAbsentReason(summary, status)}</p>;
  }
  return (
    <div className="live-run-diff">
      <dl>
        {nonEmpty(branch) && (
          <div>
            <dt>Branch</dt>
            <dd className="live-run-branch">
              <code className="mono">{branch}</code>
              <CopyButton value={branch} label="Copy" />
            </dd>
          </div>
        )}
        {nonEmpty(prUrl) && (
          <div>
            <dt>Pull request</dt>
            <dd>
              <a className="live-run-pr" href={prUrl} target="_blank" rel="noreferrer">
                <GitPullRequest size={14} strokeWidth={1.75} className="shrink-0" />
                <span>{prLabel(prUrl)}</span>
              </a>
            </dd>
          </div>
        )}
        {hasCounts && (
          <div>
            <dt>Changes</dt>
            <dd className="live-run-counts mono">
              <span className="live-run-add">+{ins}</span>
              <span className="live-run-sep">/</span>
              <span className="live-run-del">-{del}</span>
              {files.length > 0 && <span className="live-run-files"> · {files.length} {files.length === 1 ? "file" : "files"}</span>}
            </dd>
          </div>
        )}
      </dl>
      {nonEmpty(stat)
        ? <pre className="live-run-pre mono scroll-thin">{stat}</pre>
        : files.length > 0
          ? <ul className="live-run-files mono">{files.map((f) => <li key={f}>{f}</li>)}</ul>
          : <p className="live-run-empty" role="status">{diffAbsentReason(summary, status)}</p>}
    </div>
  );
}

function normalizeLog(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function duplicateWorkerOutput(output, stdout, stderr) {
  const out = normalizeLog(output);
  if (!out) return true;
  return [stdout, stderr].some((log) => {
    const text = normalizeLog(log);
    return Boolean(text) && text.includes(out);
  });
}

export default function LiveRunPanel({
  runId = null,
  status = "",
  stuck = false,
  stdoutTail = "",
  stderrTail = "",
  logs = null,
  branch = null,
  prUrl = null,
  diffSummary = null,
  diffStat = "",
  steerIssueId = null,
  steerAgentId = null,
  workerOutput = null,
  defaultOpen,
  tall = false,
  onPreview = null,
  onSteerReady = null,
}) {
  const active = runIsActive({ status, stuck });
  const [open, setOpen] = useState(defaultOpen ?? active);
  const [pane, setPane] = useState("log");
  const [live, setLive] = useState(null);
  const [fetchedLogs, setFetchedLogs] = useState([]);
  const [steer, setSteer] = useState("");
  const [sending, setSending] = useState(false);
  const tabBase = useId();
  const steerId = useId();
  const onPreviewRef = useRef(onPreview);
  onPreviewRef.current = onPreview;

  const hasExternalLogs = Array.isArray(logs);

  useEffect(() => {
    setLive(null);
    setFetchedLogs([]);
  }, [runId]);

  useEffect(() => {
    if (defaultOpen === true) setOpen(true);
  }, [defaultOpen, runId]);

  useEffect(() => {
    if (!runId || !open) return undefined;
    let alive = true;
    const pull = async () => {
      try {
        const res = await fetchRunPreview(runId);
        if (!alive || !res) return;
        setLive(res);
        if (onPreviewRef.current) onPreviewRef.current(res);
      } catch { /* preview polling is best-effort */ }
    };
    pull();
    const timer = active ? setInterval(pull, isWsLive() ? 10000 : 3500) : null;
    const offWs = onWsMessage((msg) => {
      if (!alive || !msg) return;
      if (msg.type === "run_preview" && msg.runId === runId && msg.preview) {
        setLive(msg.preview);
        if (onPreviewRef.current) onPreviewRef.current(msg.preview);
      }
      if (!hasExternalLogs && msg.type === "logs" && Array.isArray(msg.logs)) {
        const incoming = msg.logs.filter((l) => l && l.runId === runId);
        if (incoming.length) {
          setFetchedLogs((prev) => {
            const keyOf = (x) => x?.id != null ? "id:" + x.id : Number.isFinite(x?.seq) ? "seq:" + (x.runId || "") + ":" + x.seq : null;
            const seen = new Set(prev.map(keyOf).filter((k) => k !== null));
            const added = [];
            for (const x of incoming) {
              const k = keyOf(x);
              if (k !== null && seen.has(k)) continue;
              if (k !== null) seen.add(k);
              added.push(x);
            }
            if (!added.length) return prev;
            const next = [...prev, ...added];
            return next.length > 800 ? next.slice(-800) : next;
          });
        }
      }
    });
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
      offWs();
    };
  }, [runId, open, active, hasExternalLogs]);

  // Fetch full structured log envelopes for this run when caller did not supply them,
  // and poll while active as a fallback if WS frames are missed.
  useEffect(() => {
    if (!runId || !open || hasExternalLogs) return undefined;
    let alive = true;
    const load = () => api("/api/logs?runs=" + encodeURIComponent(runId))
      .then((d) => {
        if (!alive) return;
        if (Array.isArray(d?.logs)) setFetchedLogs(d.logs);
      })
      .catch(() => {});
    load();
    const timer = active ? setInterval(load, isWsLive() ? 10000 : 3500) : null;
    return () => { alive = false; if (timer) clearInterval(timer); };
  }, [runId, open, active, hasExternalLogs]);

  const effectiveLogs = hasExternalLogs ? logs : fetchedLogs;
  const logTails = useMemo(() => tailsFromLogs(effectiveLogs), [effectiveLogs]);
  const stdout = pickStr(live?.stdoutTail, stdoutTail, logTails.stdoutTail);
  const stderr = pickStr(live?.stderrTail, stderrTail, logTails.stderrTail);
  const summary = pickSummary(live?.diffSummary, diffSummary);
  const stat = pickStr(readDiffStat(live), diffStat, readDiffStat(diffSummary));
  const branchName = readBranch(live?.branch || branch, summary);
  const pull = readPr(live?.prUrl) || readPr(prUrl);
  const canSteer = Boolean(active && steerIssueId);

  const panelSteerVisible = Boolean(canSteer && open);
  useEffect(() => {
    if (onSteerReady) onSteerReady(panelSteerVisible);
    return () => { if (onSteerReady) onSteerReady(false); };
  }, [panelSteerVisible, onSteerReady]);

  const submitSteer = async (e) => {
    e.preventDefault();
    const body = steer.trim();
    if (!body || !canSteer || sending) return;
    setSending(true);
    try {
      await api("/api/control/issues/" + encodeURIComponent(steerIssueId) + "/steer", {
        method: "POST",
        body: JSON.stringify({ body, agentId: steerAgentId || undefined }),
      });
      setSteer("");
      pushToast({ ok: true, text: "Steer sent" });
    } catch (err) {
      pushToast({ ok: false, text: err?.message || "Failed to send steer" });
    } finally {
      setSending(false);
    }
  };

  const logTabId = tabBase + "-log";
  const diffTabId = tabBase + "-diff";
  const panelId = tabBase + "-panel";

  const panel = (
    <section className="live-run" aria-label="Live run details" data-live-run={runId || ""}>
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="live-run-summary">
          <ScrollText size={14} strokeWidth={1.75} className="shrink-0" />
          <span className="mono">Live log &amp; diff</span>
          {branchName && <span className="live-run-chip mono">{branchName}</span>}
          {pull && <span className="live-run-chip mono">{prLabel(pull)}</span>}
        </summary>
        <div className="live-run-body">
          <div className="live-run-tabs" role="tablist" aria-label="Run details">
            <button
              type="button"
              role="tab"
              id={logTabId}
              aria-selected={pane === "log"}
              aria-controls={panelId}
              tabIndex={pane === "log" ? 0 : -1}
              onClick={() => setPane("log")}
            >
              Log
            </button>
            <button
              type="button"
              role="tab"
              id={diffTabId}
              aria-selected={pane === "diff"}
              aria-controls={panelId}
              tabIndex={pane === "diff" ? 0 : -1}
              onClick={() => setPane("diff")}
            >
              Diff / PR
            </button>
          </div>
          <div
            role="tabpanel"
            id={panelId}
            aria-labelledby={pane === "log" ? logTabId : diffTabId}
            data-live-pane={pane}
          >
            {pane === "log"
              ? <LiveLog logs={effectiveLogs} stdout={stdout} stderr={stderr} tall={tall} />
              : <DiffView branch={branchName} prUrl={pull} summary={summary} stat={stat} status={live?.status || status} />}
          </div>
          {active && (
            <form className="live-run-steer" data-steer="1" onSubmit={submitSteer}>
              <label className="sr-only" htmlFor={steerId}>Steer active run</label>
              <Input
                id={steerId}
                value={steer}
                onChange={(e) => setSteer(e.target.value)}
                placeholder={canSteer ? "Steer this run…" : "No issue on this run to steer"}
                disabled={!canSteer || sending}
                aria-disabled={!canSteer || sending}
                className="text-xs mono"
              />
              <Button variant="primary" type="submit" disabled={!canSteer || sending || !steer.trim()} data-action="steer-run">
                <Send size={14} strokeWidth={1.75} className="shrink-0" />
                {sending ? "Sending" : "Steer"}
              </Button>
            </form>
          )}
        </div>
      </details>
    </section>
  );
  if (workerOutput === null) return panel;
  return (
    <>
      {panel}
      {!duplicateWorkerOutput(workerOutput, stdout, stderr) && (
        <div data-worker-output="1">
          <div className="mono text-[10px] uppercase tracking-wider text-white/45 mb-1">Worker Output</div>
          <pre className="msn-worker-log scroll-thin mono text-[11px] whitespace-pre-wrap break-words">{workerOutput}</pre>
        </div>
      )}
    </>
  );
}

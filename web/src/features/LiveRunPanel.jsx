import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { GitPullRequest, ScrollText, Send } from "lucide-react";
import { api, fetchRunPreview } from "../api.js";
import { pushToast } from "../toast.js";
import { isWsLive, onWsMessage } from "../wsBus.js";
import { Button, CopyButton, Input } from "../ui/index.js";
import { parseLogStream } from "../logParse.js";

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

// diffSummary is a structured object on the backend branch, with git diff --stat
// text on diffStat (top-level or inside the object). A string diffSummary is
// accepted when that is the stat text itself.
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

const LOG_KIND_LABEL = {
  message: "message",
  thinking: "thinking",
  tool: "tool",
  result: "tool result",
  done: "result",
  error: "error",
  system: "system",
  prompt: "prompt",
  text: "",
};

function ParsedLog({ items }) {
  return (
    <ol className="live-run-parsed" data-parsed-log="1">
      {items.map((it, i) => (
        <li key={i} className={"live-run-ev live-run-ev-" + it.kind}>
          {it.kind !== "text" && (
            <span className="live-run-ev-kind mono">{it.kind === "tool" ? (it.name || "tool") : LOG_KIND_LABEL[it.kind] || it.kind}</span>
          )}
          <span className="live-run-ev-text">{it.text}</span>
        </li>
      ))}
    </ol>
  );
}

function LogView({ stdout, stderr }) {
  const ref = useRef(null);
  const follow = useRef(true);
  const [raw, setRaw] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [stdout, stderr, raw]);
  const hasOut = nonEmpty(stdout);
  const hasErr = nonEmpty(stderr);
  const parsedOut = useMemo(() => parseLogStream(stdout), [stdout]);
  const parsedErr = useMemo(() => parseLogStream(stderr), [stderr]);
  const hasJson = parsedOut.jsonLines + parsedErr.jsonLines > 0;
  if (!hasOut && !hasErr) {
    return <p className="live-run-empty" role="status">No log yet</p>;
  }
  const showRaw = raw || !hasJson;
  return (
    <div className="live-run-logwrap">
      {hasJson && (
        <div className="live-run-logbar">
          <span className="mono live-run-empty">{showRaw ? "Raw event stream" : "Parsed messages and tool calls"}</span>
          <button type="button" className="live-run-rawtoggle mono" aria-pressed={raw} onClick={() => setRaw((v) => !v)} data-action="toggle-raw-log">
            {raw ? "Parsed" : "Raw"}
          </button>
        </div>
      )}
      <div
        ref={ref}
        className="live-run-log scroll-thin"
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
        }}
      >
        <div className="live-run-stream">
          <div className="live-run-k">stdout</div>
          {hasOut ? (showRaw ? <pre className="live-run-pre">{stdout}</pre> : <ParsedLog items={parsedOut.items} />) : <p className="live-run-empty">No stdout yet</p>}
        </div>
        {(hasErr || showRaw) && (
          <div className="live-run-stream">
            <div className="live-run-k">stderr</div>
            {hasErr ? (showRaw ? <pre className="live-run-pre live-run-pre-err">{stderr}</pre> : <ParsedLog items={parsedErr.items} />) : <p className="live-run-empty">No stderr</p>}
          </div>
        )}
      </div>
    </div>
  );
}

export function diffAbsentReason({ status = "", branch = "", summary = null } = {}) {
  const st = String(status || "").toLowerCase();
  const note = summary && typeof summary === "object" && typeof summary.note === "string" ? summary.note : "";
  if (/worktree removed/.test(note)) return "No diff saved: the run's worktree was removed before the diff was captured.";
  if (/diff failed/.test(note)) return "Diff could not be computed: " + note;
  if (ACTIVE.has(st)) return "No diff yet — changes appear here while the run edits files.";
  if (!branch && !(summary && typeof summary === "object" && summary.worktreePath)) return "No diff: this run had no git worktree (for example a supervisor turn or a non-git folder).";
  if (TERMINAL.has(st)) return "No file changes recorded for this run: the branch has no commits or edits beyond its base.";
  return "No diff yet";
}

function DiffView({ branch, prUrl, summary, stat, status = "" }) {
  const files = summary && typeof summary === "object" && Array.isArray(summary.changedFiles) ? summary.changedFiles : [];
  const insertions = summary && typeof summary === "object" ? Number(summary.insertions || 0) : 0;
  const deletions = summary && typeof summary === "object" ? Number(summary.deletions || 0) : 0;
  const shown = files.slice(0, 12);
  const extra = files.length - shown.length;
  return (
    <div className="live-run-diff" data-diff-pr="1">
      <dl>
        <div>
          <dt>Branch</dt>
          <dd>
            {branch ? (
              <span className="copy-host live-run-branch">
                <span className="truncate" title={branch}>{branch}</span>
                <CopyButton value={branch} label="Copy branch name" />
              </span>
            ) : <span className="live-run-empty">No branch yet</span>}
          </dd>
        </div>
        <div>
          <dt>Pull request</dt>
          <dd>
            {prUrl ? (
              <a href={prUrl} target="_blank" rel="noopener noreferrer" className="live-run-pr" data-pr-link="1">
                <GitPullRequest size={12} strokeWidth={1.75} className="shrink-0" />
                {prLabel(prUrl)}
              </a>
            ) : <span className="live-run-empty">No pull request yet</span>}
          </dd>
        </div>
      </dl>
      {(files.length > 0 || insertions > 0 || deletions > 0) && (
        <p className="live-run-counts">
          <span className="live-run-add">+{insertions}</span>
          <span className="live-run-sep"> / </span>
          <span className="live-run-del">-{deletions}</span>
          <span className="live-run-sep"> · {files.length} {files.length === 1 ? "file" : "files"}</span>
        </p>
      )}
      {shown.length > 0 && (
        <ul className="live-run-files">
          {shown.map((file) => <li key={file} className="truncate" title={file}>{file}</li>)}
          {extra > 0 && <li className="live-run-empty">+{extra} more</li>}
        </ul>
      )}
      {stat ? <pre className="live-run-pre">{stat}</pre> : files.length === 0 ? <p className="live-run-empty" role="status" data-diff-absent="1">{diffAbsentReason({ status, branch, summary })}</p> : null}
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
  branch = null,
  prUrl = null,
  diffSummary = null,
  diffStat = "",
  logs = null,
  steerIssueId = null,
  steerAgentId = null,
  onPreview = null,
  onSteered = null,
  onSteerReady = null,
  workerOutput = null,
}) {
  const uid = useId();
  const logTabId = uid + "-log";
  const diffTabId = uid + "-diff";
  const panelId = uid + "-panel";
  const steerId = uid + "-steer";
  const [pane, setPane] = useState("log");
  const [steer, setSteer] = useState("");
  const [sending, setSending] = useState(false);
  const [live, setLive] = useState(null);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    setLive(null);
    setSteer("");
    if (!runId) return undefined;
    let cancelled = false;
    const load = () => {
      fetchRunPreview(runId).then((row) => {
        if (!cancelled && row) setLive(row);
      });
    };
    load();
    if (!runIsActive({ status, stuck })) return () => { cancelled = true; };
    // While the socket is live, log lines push a refresh (debounced); poll only as a fallback.
    const timer = window.setInterval(() => { if (!isWsLive()) load(); }, 4000);
    let deb = null;
    const off = onWsMessage((m) => {
      const hit = m?.type === "sync_reset" || (m?.type === "logs" && Array.isArray(m.logs) && m.logs.some((l) => l.runId === runId));
      if (!hit || deb) return;
      deb = window.setTimeout(() => { deb = null; load(); }, 700);
    });
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      off();
      if (deb) window.clearTimeout(deb);
    };
  }, [runId, status, stuck]);

  useEffect(() => {
    if (live) onPreview?.(live);
  }, [live, onPreview]);

  const active = runIsActive({ status: live?.status || status, stuck: live?.status ? false : stuck });
  const canSteer = Boolean(steerIssueId);

  useEffect(() => {
    onSteerReady?.(Boolean(open && active && canSteer));
    return () => onSteerReady?.(false);
  }, [open, active, canSteer, onSteerReady]);

  const fallback = tailsFromLogs(logs);
  const stderr = pickStr(live?.stderrTail, stderrTail, fallback.stderrTail);
  const recordedStdout = pickStr(live?.stdoutTail, stdoutTail, fallback.stdoutTail);
  const stdout = !nonEmpty(recordedStdout) && !nonEmpty(stderr) && nonEmpty(workerOutput) ? workerOutput : recordedStdout;
  const summary = pickSummary(live?.diffSummary, diffSummary);
  const stat = readDiffStat({ diffStat: pickStr(live?.diffStat, diffStat), diffSummary: summary });
  const branchName = readBranch(pickStr(live?.branch, branch), summary);
  const pull = readPr(pickStr(live?.prUrl, prUrl));

  const submitSteer = async (e) => {
    e.preventDefault();
    const text = steer.trim();
    if (!text || !canSteer || sending) return;
    setSending(true);
    try {
      await api("/api/control/issues/" + encodeURIComponent(steerIssueId) + "/steer", {
        method: "POST",
        body: JSON.stringify({ body: text, agentId: steerAgentId || undefined }),
      });
      setSteer("");
      pushToast({ ok: true, text: "Steered" });
      onSteered?.();
    } catch (err) {
      pushToast({ ok: false, text: err?.message || "Steer failed" });
    } finally {
      setSending(false);
    }
  };

  const panel = (
    <section className="live-run" data-live-run="1" aria-label="Live log, diff, and steer">
      <details
        className="live-run-details"
        open={open}
        onToggle={(e) => setOpen(e.currentTarget.open)}
      >
        <summary className="live-run-summary">
          <ScrollText size={14} strokeWidth={1.75} className="shrink-0" />
          Live log &amp; diff
        </summary>
        <div className="live-run-body">
          <div className="live-run-tabs" role="tablist" aria-label="Run preview">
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
              ? <LogView stdout={stdout} stderr={stderr} />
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

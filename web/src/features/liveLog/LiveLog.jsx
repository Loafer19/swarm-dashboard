import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePlus,
  FileText,
  FolderSearch,
  Loader2,
  Pause,
  Pencil,
  Play,
  Search,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { fmtDur, timeKyiv } from "../../App.jsx";
import { StatusPill, StuckBadge } from "../../views/CardsView.jsx";
import { parseLiveLogEvents } from "./parseLiveLog.js";

const FILTERS = [
  { id: "all", label: "All" },
  { id: "tools", label: "Tools" },
  { id: "errors", label: "Errors" },
];

const TOOL_ICON = {
  read: FileText,
  shell: Terminal,
  search: Search,
  edit: Pencil,
  write: FilePlus,
  glob: FolderSearch,
  tool: Wrench,
};

function formatDurationMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return Math.round(ms) + "ms";
  if (ms < 60_000) return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + "s";
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return m + "m " + s + "s";
}

function buildEvents(logs, stdout, stderr) {
  if (Array.isArray(logs) && logs.length > 0) return logs;
  const out = [];
  if (typeof stdout === "string" && stdout.trim()) {
    const lines = stdout.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) out.push({ id: "out-" + i, stream: "stdout", message: lines[i] });
    }
  }
  if (typeof stderr === "string" && stderr.trim()) {
    const lines = stderr.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) out.push({ id: "err-" + i, stream: "stderr", level: "error", message: lines[i] });
    }
  }
  return out;
}

function rawLinesFrom(events) {
  const out = [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev) continue;
    let text = "";
    if (typeof ev === "string") text = ev;
    else if (typeof ev.message === "string" && ev.message) text = ev.message;
    else if (ev.payload != null) {
      try { text = JSON.stringify(ev.payload); } catch { text = String(ev.payload); }
    } else {
      try { text = JSON.stringify(ev); } catch { text = String(ev); }
    }
    if (!text) continue;
    out.push({
      id: ev.id || "raw-" + i,
      at: ev.at || null,
      isErr: ev.stream === "stderr" || ev.type === "stderr" || ev.level === "error",
      text,
    });
  }
  return out;
}

function formatRowsForCopy(rows) {
  return rows.map((row) => {
    const ts = row.timestamp ? "[" + timeKyiv(row.timestamp) + "] " : "";
    if (row.kind === "tool") {
      const head = ts + (row.toolName || "Tool") + (row.argsSummary ? " " + row.argsSummary : "")
        + (row.status ? " (" + row.status + (row.durationMs != null ? ", " + formatDurationMs(row.durationMs) : "") + ")" : "");
      return row.output ? head + "\n" + row.output : head;
    }
    if (row.kind === "thinking") return ts + "[thinking] " + (row.output || row.argsSummary || "");
    if (row.kind === "error") return ts + "[error] " + (row.output || row.argsSummary || "");
    return ts + (row.output || row.argsSummary || "");
  }).join("\n\n");
}

function ToolRow({ row, expanded, onToggle }) {
  const Icon = TOOL_ICON[row.icon] || Wrench;
  const hasOutput = Boolean(row.output && row.output.trim());
  const dur = formatDurationMs(row.durationMs);
  const ts = row.timestamp ? timeKyiv(row.timestamp) : "";
  const status = row.status || "ok";

  return (
    <li className={"live-log-item live-log-tool is-" + status} data-live-row="tool" data-tool-status={status}>
      <button
        type="button"
        className="live-log-tool-head"
        onClick={hasOutput ? onToggle : undefined}
        disabled={!hasOutput}
        aria-expanded={hasOutput ? expanded : undefined}
        data-action={hasOutput ? "toggle-tool-output" : undefined}
      >
        <span className="live-log-tool-chevron" aria-hidden="true">
          {hasOutput ? (expanded ? <ChevronDown size={13} strokeWidth={1.75} /> : <ChevronRight size={13} strokeWidth={1.75} />) : null}
        </span>
        <span className="live-log-tool-icon" aria-hidden="true">
          <Icon size={13} strokeWidth={1.75} />
        </span>
        <span className="live-log-tool-name mono">{row.toolName || "Tool"}</span>
        <span className="live-log-tool-args mono truncate" title={row.argsSummary || ""}>
          {row.argsSummary || ""}
        </span>
        <span className="live-log-tool-meta mono">
          {dur && <span className="live-log-dur">{dur}</span>}
          {ts && <span className="live-log-ts">{ts}</span>}
          <span className={"live-log-status is-" + status} title={status} aria-label={status}>
            {status === "running" && <Loader2 size={12} strokeWidth={2} className="live-log-spin" />}
            {status === "ok" && <Check size={12} strokeWidth={2.25} />}
            {status === "error" && <XCircle size={12} strokeWidth={2} />}
          </span>
        </span>
      </button>
      {hasOutput && expanded && (
        <pre className="live-log-output scroll-thin mono" data-tool-output="1">{row.output}</pre>
      )}
    </li>
  );
}

function ThinkingRow({ row, expanded, onToggle }) {
  const full = row.output || row.argsSummary || "";
  const preview = full.replace(/\s+/g, " ").trim();
  const ts = row.timestamp ? timeKyiv(row.timestamp) : "";
  return (
    <li className="live-log-item live-log-thinking" data-live-row="thinking">
      <button
        type="button"
        className="live-log-think-head"
        onClick={onToggle}
        aria-expanded={expanded}
        data-action="toggle-thinking"
      >
        <span className="live-log-tool-chevron" aria-hidden="true">
          {expanded ? <ChevronDown size={13} strokeWidth={1.75} /> : <ChevronRight size={13} strokeWidth={1.75} />}
        </span>
        <Brain size={12} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
        <span className="live-log-think-label mono">Thinking</span>
        {!expanded && <span className="live-log-think-preview truncate">{preview}</span>}
        {ts && <span className="live-log-ts mono ml-auto">{ts}</span>}
      </button>
      {expanded && <div className="live-log-think-body">{full}</div>}
    </li>
  );
}

export default function LiveLog({
  logs = null,
  stdout = "",
  stderr = "",
  run = null,
  showRunHeader = false,
  tall = false,
  emptyText = "No log entries yet",
}) {
  const [view, setView] = useState("parsed");
  const [filter, setFilter] = useState("all");
  const [paused, setPaused] = useState(false);
  const [frozen, setFrozen] = useState([]);
  const [follow, setFollow] = useState(true);
  const [atBottom, setAtBottom] = useState(true);
  const [expandedIds, setExpandedIds] = useState(() => ({}));
  const [copied, setCopied] = useState(false);
  const scrollRef = useRef(null);

  const liveEvents = useMemo(() => buildEvents(logs, stdout, stderr), [logs, stdout, stderr]);
  const sourceEvents = paused ? frozen : liveEvents;

  const parsedRows = useMemo(() => parseLiveLogEvents(sourceEvents), [sourceEvents]);
  const rawLines = useMemo(() => (view === "raw" ? rawLinesFrom(sourceEvents) : []), [sourceEvents, view]);

  const counts = useMemo(() => {
    let tools = 0;
    let errors = 0;
    for (const r of parsedRows) {
      if (r.kind === "tool") tools += 1;
      if (r.kind === "error" || (r.kind === "tool" && r.status === "error")) errors += 1;
    }
    return { all: parsedRows.length, tools, errors };
  }, [parsedRows]);

  const filteredRows = useMemo(() => {
    if (filter === "tools") return parsedRows.filter((r) => r.kind === "tool");
    if (filter === "errors") return parsedRows.filter((r) => r.kind === "error" || (r.kind === "tool" && r.status === "error"));
    return parsedRows;
  }, [parsedRows, filter]);

  const toggleExpand = (id) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setAtBottom(true);
    setFollow(true);
  };

  useEffect(() => {
    if (!follow || paused) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [filteredRows, rawLines, follow, paused, view]);

  const onScroll = (e) => {
    const el = e.currentTarget;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 36;
    setAtBottom(nearBottom);
    if (!nearBottom && follow) setFollow(false);
    if (nearBottom && !follow && !paused) setFollow(true);
  };

  const togglePause = () => {
    if (!paused && !follow) {
      scrollToBottom();
      return;
    }
    if (!paused) {
      setFrozen(liveEvents);
      setPaused(true);
      setFollow(false);
    } else {
      setPaused(false);
      setFollow(true);
    }
  };

  const copyLog = async () => {
    const text = view === "parsed"
      ? formatRowsForCopy(filteredRows)
      : rawLinesFrom(sourceEvents).map((l) => (l.at ? timeKyiv(l.at) + "  " : "") + l.text).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const runMeta = run
    ? fmtDur(run.startedAt || run.createdAt, run.finishedAt) + (run.issueIdentifier ? " · " + run.issueIdentifier : "")
    : "";
  const showJump = !atBottom && (view === "parsed" ? filteredRows.length > 0 : rawLines.length > 0);

  return (
    <div className={"live-log" + (tall ? " is-tall" : "")} data-live-log-root="1">
      {showRunHeader && (
        <div className="live-log-runhead">
          {run ? <StatusPill status={run.status} /> : <span className="ui-field-hint">No run</span>}
          {run?.stuck && <StuckBadge minutes={run.stuckMinutes} />}
          {runMeta && <span className="mono live-log-runmeta truncate min-w-0" title={runMeta}>{runMeta}</span>}
        </div>
      )}

      <div className="live-log-bar select-none">
        <div className="seg" role="tablist" aria-label="Log view">
          <button
            type="button"
            role="tab"
            aria-selected={view === "parsed"}
            data-on={view === "parsed" ? "1" : "0"}
            data-live-view-tab="parsed"
            onClick={() => setView("parsed")}
          >
            Log
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "raw"}
            data-on={view === "raw" ? "1" : "0"}
            data-live-view-tab="raw"
            onClick={() => setView("raw")}
          >
            Raw
          </button>
        </div>

        {view === "parsed" && (
          <div className="seg" role="group" aria-label="Log filter">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                data-on={filter === f.id ? "1" : "0"}
                data-live-filter={f.id}
                aria-pressed={filter === f.id}
                onClick={() => setFilter(f.id)}
              >
                <span>{f.label}</span>
                {f.id !== "all" && counts[f.id] > 0 && (
                  <span className="live-log-badge mono">{counts[f.id]}</span>
                )}
              </button>
            ))}
          </div>
        )}

        <div className="live-log-actions">
          <button
            type="button"
            className={"live-log-btn mono" + (paused ? " is-warn" : follow ? " is-on" : "")}
            onClick={togglePause}
            aria-pressed={paused}
            data-action="toggle-pause"
            title={paused ? "Resume live stream" : !follow ? "Follow latest" : "Pause live stream"}
          >
            {paused ? <Play size={12} strokeWidth={1.75} /> : !follow ? <ArrowDown size={12} strokeWidth={1.75} /> : <Pause size={12} strokeWidth={1.75} />}
            <span>{paused ? "Resume" : !follow ? "Follow" : "Pause"}</span>
          </button>
          <button
            type="button"
            className="live-log-btn mono"
            onClick={copyLog}
            data-action="copy-log"
            title="Copy visible log"
          >
            {copied ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.75} />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      </div>

      <div className="live-log-viewport-wrap">
        <div
          ref={scrollRef}
          onScroll={onScroll}
          className="live-log-viewport scroll-thin"
          data-live-log={view}
        >
          {view === "parsed" ? (
            filteredRows.length === 0 ? (
              <p className="live-run-empty" role="status">
                {parsedRows.length === 0 ? emptyText : "No matching entries"}
              </p>
            ) : (
              <ol className="live-log-list" data-parsed-log="1">
                {filteredRows.map((row) => {
                  if (row.kind === "tool") {
                    return (
                      <ToolRow
                        key={row.id}
                        row={row}
                        expanded={Boolean(expandedIds[row.id])}
                        onToggle={() => toggleExpand(row.id)}
                      />
                    );
                  }
                  if (row.kind === "thinking") {
                    return (
                      <ThinkingRow
                        key={row.id}
                        row={row}
                        expanded={Boolean(expandedIds[row.id])}
                        onToggle={() => toggleExpand(row.id)}
                      />
                    );
                  }
                  if (row.kind === "error") {
                    const ts = row.timestamp ? timeKyiv(row.timestamp) : "";
                    return (
                      <li key={row.id} className="live-log-item live-log-error" data-live-row="error">
                        <AlertTriangle size={13} strokeWidth={1.75} className="shrink-0 live-log-err-icon" aria-hidden="true" />
                        <div className="live-log-err-text mono">{row.output || row.argsSummary}</div>
                        {ts && <span className="live-log-ts mono shrink-0">{ts}</span>}
                      </li>
                    );
                  }
                  const ts = row.timestamp ? timeKyiv(row.timestamp) : "";
                  return (
                    <li key={row.id} className="live-log-item live-log-message" data-live-row="message">
                      <div className="live-log-msg-text">{row.output || row.argsSummary}</div>
                      {ts && <span className="live-log-ts mono shrink-0">{ts}</span>}
                    </li>
                  );
                })}
              </ol>
            )
          ) : rawLines.length === 0 ? (
            <p className="live-run-empty" role="status">{emptyText}</p>
          ) : (
            <div className="live-log-raw mono" data-raw-log="1">
              {rawLines.map((line) => (
                <div key={line.id} className={"live-log-raw-line" + (line.isErr ? " is-err" : "")}>
                  {line.at && <span className="live-log-ts">{timeKyiv(line.at)}</span>}
                  <span>{line.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {showJump && (
          <button
            type="button"
            className="live-log-jump mono"
            onClick={scrollToBottom}
            data-action="jump-to-latest"
          >
            <ArrowDown size={13} strokeWidth={2} />
            <span>Jump to latest</span>
          </button>
        )}
      </div>
    </div>
  );
}

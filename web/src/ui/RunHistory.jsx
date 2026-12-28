import React from "react";
import { CopyPlus, History, RotateCcw } from "lucide-react";
import { Button } from "./Button.jsx";
import { ConfirmDeleteButton } from "./ConfirmDeleteButton.jsx";
import { CopyButton } from "./CopyButton.jsx";
import { Hint } from "./Tooltip.jsx";

const FILTER_OPTIONS = [
  ["all", "All"],
  ["active", "Active"],
  ["done", "Done"],
  ["failed", "Failed"],
];

const STATUS_TONE = {
  running: "running",
  starting: "running",
  queued: "running",
  waiting_approval: "warn",
  waiting_gate: "warn",
  waiting_human: "warn",
  escalated: "warn",
  paused: "warn",
  timed_out: "warn",
  done: "idle",
  completed: "idle",
  succeeded: "idle",
  failed: "error",
  error: "error",
  rejected: "error",
  budget_stopped: "error",
  stopped: "muted",
  cancelled: "muted",
};

/**
 * Statuses that still occupy the orchestrator. Anything else is finished
 * (done / completed / succeeded / failed / error / rejected / stopped /
 * cancelled / budget_stopped / timed_out / …) and may be deleted.
 * Mirrors the server guards: playbook runs {running, waiting_approval, waiting_gate},
 * missions {running, waiting_human}.
 */
export const HISTORY_ACTIVE_STATUSES = new Set([
  "running",
  "starting",
  "queued",
  "pending",
  "waiting_approval",
  "waiting_gate",
  "waiting_human",
]);

export function isHistoryActive(status) {
  return HISTORY_ACTIVE_STATUSES.has(String(status || "").toLowerCase());
}

/** Bucket used by the All | Active | Done | Failed filter, identical for runs and missions. */
export function historyBucket(status) {
  if (isHistoryActive(status)) return "active";
  const s = String(status || "").toLowerCase();
  if (s === "done" || s === "completed" || s === "succeeded" || s === "success") return "done";
  return "failed";
}

export function matchesHistoryFilter(status, filter) {
  if (!filter || filter === "all") return true;
  return historyBucket(status) === filter;
}

export function countFinished(items) {
  return (items || []).filter((x) => !isHistoryActive(x.status)).length;
}

/**
 * Unified toolbar for Run History in both DAG Pipelines and Supervisor Missions.
 * Title is always "Run History" (rendered uppercase by CSS) with the same icon and count pill.
 */
export function HistoryToolbar({
  title = "Run History",
  count = 0,
  totalCount = 0,
  filter = "all",
  onFilterChange,
  filterAriaLabel = "Filter run history by status",
  filterAttr = "run", // "run" -> data-run-filter, "mission" -> data-mission-filter
  finishedCount = 0,
  onClearFinished,
  clearTooltip = "Remove all finished, failed, and stopped items",
  clearDataAction = "clear-finished",
  extraRight = null,
}) {
  const countText = filter !== "all" ? count + "/" + totalCount : String(count);
  return (
    <div className="history-toolbar" data-history-toolbar="1">
      <div className="history-heading">
        <History size={14} strokeWidth={1.75} className="history-heading-icon shrink-0" aria-hidden="true" />
        <span className="history-heading-label mono">{title}</span>
        <span className="history-count-badge mono">{countText}</span>
      </div>
      <div className="history-toolbar-right">
        <div className="seg" role="tablist" aria-label={filterAriaLabel}>
          {FILTER_OPTIONS.map(([id, label]) => {
            const extraAttr = filterAttr === "mission" ? { "data-mission-filter": id } : { "data-run-filter": id };
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={filter === id}
                data-on={filter === id ? "1" : "0"}
                onClick={() => onFilterChange?.(id)}
                {...extraAttr}
              >
                {label}
              </button>
            );
          })}
        </div>
        {finishedCount > 0 && onClearFinished && (
          <ConfirmDeleteButton
            className="history-clear-btn"
            label={"Clear finished (" + finishedCount + ")"}
            confirmLabel={"Confirm (" + finishedCount + ")?"}
            tooltip={clearTooltip}
            dataAction={clearDataAction}
            onConfirm={onClearFinished}
          />
        )}
        {extraRight}
      </div>
    </div>
  );
}

/**
 * Identical row actions for DAG runs and Supervisor missions, always in this order:
 *   1. Copy ID   2. Re-run (DAG) / Clone (Mission)   3. Delete (2-step)
 * Delete is enabled for every non-active status; active items show it disabled with an explanation.
 */
export function HistoryActions({
  id,
  status,
  kind = "run", // "run" | "mission"
  title = "",
  onRepeat,
  onDelete,
}) {
  const active = isHistoryActive(status);
  const isMission = kind === "mission";
  const RepeatIcon = isMission ? CopyPlus : RotateCcw;
  const repeatTip = isMission ? "Clone mission goal & settings into New Mission" : "Re-run with same playbook & task";
  const noun = isMission ? "mission" : "run";
  return (
    <>
      <CopyButton value={id} label={"Copy " + noun + " ID"} alwaysVisible size={14} />
      {onRepeat && (
        <Hint content={repeatTip} side="top">
          <Button
            variant="ghost"
            size="sm"
            className="history-icon-btn"
            onClick={(e) => { e.stopPropagation(); onRepeat(); }}
            aria-label={(isMission ? "Clone " : "Re-run ") + (title || id)}
            data-action={isMission ? "clone-mission-row" : "rerun-playbook"}
          >
            <RepeatIcon size={14} strokeWidth={1.75} className="shrink-0" />
          </Button>
        </Hint>
      )}
      {onDelete && (
        <ConfirmDeleteButton
          iconOnly
          disabled={active}
          tooltip={active ? "Active " + noun + "s can't be deleted — stop it first" : "Delete " + noun}
          ariaLabel={active ? "Cannot delete active " + noun + " " + (title || id) : "Delete " + noun + " " + (title || id)}
          dataAction={isMission ? "delete-mission-row" : "delete-run"}
          onConfirm={onDelete}
        />
      )}
    </>
  );
}

/**
 * Unified compact row/card for a historical DAG Run or Supervisor Mission.
 */
export function HistoryItem({
  id,
  selected = false,
  onSelect,
  status = "done",
  statusLabel = null,
  title,
  subtitle = "",
  tooltip = "",
  meta = [],
  bar = null,
  copyId = "",
  copyLabel = "Copy ID",
  actions = null,
  dataAttr = {},
  buttonDataAttr = {},
}) {
  const tone = STATUS_TONE[status] || "muted";
  const isActive = isHistoryActive(status);
  const fullTooltip = tooltip || [title, subtitle, statusLabel || status].filter(Boolean).join(" · ");
  const cleanMeta = (Array.isArray(meta) ? meta : [meta]).filter((v) => v != null && v !== "");

  return (
    <div
      className={"history-item hover-reveal-host copy-host" + (selected ? " is-selected" : "")}
      data-selected={selected ? "1" : "0"}
      data-history-tone={tone}
      data-history-active={isActive ? "1" : "0"}
      {...dataAttr}
    >
      <button
        type="button"
        className="history-item-main"
        aria-pressed={selected}
        onClick={onSelect}
        {...buttonDataAttr}
      >
        <span className={"history-dot history-dot-" + tone + (isActive ? " is-live" : "")} aria-hidden="true" />
        <div className="history-item-body">
          <div className="history-item-top">
            <Hint content={fullTooltip} side="top" align="start">
              <span className="history-item-title truncate">
                <strong>{title}</strong>
                {subtitle ? <span className="history-item-sub"> · {subtitle}</span> : null}
              </span>
            </Hint>
            <span className={"history-status-pill mono history-pill-" + tone}>
              {statusLabel || String(status).replace(/_/g, " ")}
            </span>
          </div>
          {(cleanMeta.length > 0 || bar) && (
            <div className="history-item-meta mono">
              {cleanMeta.map((part, idx) => (
                <React.Fragment key={idx}>
                  {idx > 0 && <span className="history-meta-sep" aria-hidden="true">·</span>}
                  <span className="history-meta-part">{part}</span>
                </React.Fragment>
              ))}
              {bar && <span className="history-meta-bar">{bar}</span>}
            </div>
          )}
        </div>
      </button>
      <div className="history-item-actions hover-reveal-actions">
        {actions || (copyId && <CopyButton value={copyId} label={copyLabel} alwaysVisible size={14} />)}
      </div>
    </div>
  );
}

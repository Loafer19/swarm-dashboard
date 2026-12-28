import React from "react";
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
  escalated: "warn",
  paused: "warn",
  done: "idle",
  completed: "idle",
  succeeded: "idle",
  failed: "error",
  error: "error",
  stopped: "muted",
  cancelled: "muted",
};

const ACTIVE_SET = new Set(["running", "starting", "queued", "waiting_approval", "escalated"]);

/**
 * Unified toolbar for Past Runs / History in both DAG Pipelines and Supervisor Missions.
 */
export function HistoryToolbar({
  title,
  count = 0,
  totalCount = 0,
  filter = "all",
  onFilterChange,
  filterAriaLabel = "Filter history by status",
  filterAttr = "run", // "run" -> data-run-filter, "mission" -> data-mission-filter
  finishedCount = 0,
  onClearFinished,
  clearTooltip = "Remove all completed, failed, and stopped items",
  clearDataAction = "clear-finished",
  extraRight = null,
}) {
  const countText = filter !== "all" ? count + "/" + totalCount : String(count);
  return (
    <div className="history-toolbar" data-history-toolbar="1">
      <div className="history-heading">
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
            label={"Clear finished (" + finishedCount + ")"}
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
  const isActive = ACTIVE_SET.has(status);
  const fullTooltip = tooltip || [title, subtitle, statusLabel || status].filter(Boolean).join(" · ");
  const cleanMeta = (Array.isArray(meta) ? meta : [meta]).filter((v) => v != null && v !== "");

  return (
    <div
      className={"history-item hover-reveal-host copy-host" + (selected ? " is-selected" : "")}
      data-selected={selected ? "1" : "0"}
      data-history-tone={tone}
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
        {copyId && <CopyButton value={copyId} label={copyLabel} onHover={false} />}
        {actions}
      </div>
    </div>
  );
}

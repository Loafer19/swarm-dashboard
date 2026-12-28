import React from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";

// Shown instead of an empty state when a view's data failed to load.
export function LoadError({ title = "data", message = "", onRetry, compact = false }) {
  return (
    <div className={"glass load-error" + (compact ? " load-error-compact" : "")} role="alert" data-load-error="1">
      <AlertTriangle size={18} strokeWidth={1.75} className="text-red-300" />
      <div className="load-error-title">Could not load {title}</div>
      {message && <div className="load-error-msg mono">{message}</div>}
      <div className="load-error-msg">This is a loading error, not an empty list. Nothing was deleted.</div>
      {onRetry && (
        <button type="button" className="msn-bb-filter mono" onClick={onRetry} data-action="retry-load">
          <RefreshCw size={12} strokeWidth={1.75} className="inline mr-1" /> Retry
        </button>
      )}
    </div>
  );
}

export default LoadError;

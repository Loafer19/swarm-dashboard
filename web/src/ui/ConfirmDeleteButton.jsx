import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";
import { Hint } from "./Tooltip.jsx";

export function ConfirmDeleteButton({
  onConfirm,
  label = "",
  confirmLabel = "Confirm?",
  tooltip = "Delete",
  ariaLabel,
  disabled = false,
  size = "sm",
  iconOnly = false,
  className = "",
  dataAction,
}) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const timerRef = useRef(0);

  useEffect(() => {
    if (!armed) return;
    timerRef.current = window.setTimeout(() => setArmed(false), 3500);
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setArmed(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.clearTimeout(timerRef.current);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [armed]);

  const onClick = async (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (disabled || busy) return;
    if (!armed) {
      setArmed(true);
      return;
    }
    window.clearTimeout(timerRef.current);
    setBusy(true);
    try {
      await onConfirm?.();
    } finally {
      setBusy(false);
      setArmed(false);
    }
  };

  const sizeCls = size === "md" ? "ui-btn-md" : "ui-btn-sm";
  const btn = (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || busy}
      aria-label={armed ? "Click again to confirm deletion" : (ariaLabel || tooltip || label || "Delete")}
      data-action={dataAction}
      data-confirm-armed={armed ? "1" : "0"}
      className={
        "ui-btn confirm-del-btn " +
        sizeCls +
        (armed ? " ui-btn-danger confirm-del-armed" : " ui-btn-ghost") +
        (iconOnly && !armed ? " confirm-del-icon" : "") +
        (className ? " " + className : "")
      }
    >
      {armed ? (
        <>
          <AlertTriangle size={12} strokeWidth={1.75} className="shrink-0" />
          <span>{busy ? "…" : confirmLabel}</span>
        </>
      ) : (
        <>
          <Trash2 size={14} strokeWidth={1.75} className="shrink-0" />
          {!iconOnly && label && <span>{label}</span>}
        </>
      )}
    </button>
  );

  return tooltip && !armed ? <Hint content={tooltip} side="top">{btn}</Hint> : btn;
}

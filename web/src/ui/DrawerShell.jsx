import React, { useEffect } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { Hint } from "./Tooltip.jsx";

const SIZE_CLASS = {
  sm: "drawer-size-sm",
  md: "drawer-size-md",
  lg: "drawer-size-lg",
};

/**
 * Unified slide-over DrawerShell shared by Settings, Attention Inbox,
 * Inspector (docked mode), Playbook Editor, and Worker Logs.
 */
export function DrawerShell({
  open = true,
  onOpenChange,
  onClose,
  mode = "dialog", // "dialog" | "docked"
  size = "md", // "sm" (380px) | "md" (440px) | "lg" (540px)
  icon = null,
  title,
  subtitle = null,
  badge = null,
  label,
  headerActions = null,
  tabs = null,
  children,
  footer = null,
  container,
  onOpenAutoFocus,
  bodyClassName = "",
  className = "",
}) {
  const handleClose = () => {
    if (onClose) onClose();
    else onOpenChange?.(false);
  };

  useEffect(() => {
    if (mode !== "docked" || !open) return;
    const onKey = (e) => {
      if (e.key === "Escape") {
        // Ignore if a modal or confirm-armed button handled it
        if (document.querySelector('[data-confirm-armed="1"]')) return;
        handleClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, open]);

  if (!open) return null;

  const sizeCls = SIZE_CLASS[size] || SIZE_CLASS.md;
  const closeLabel = "Close " + (label || title || "panel");

  const headerInner = (
    <div className="drawer-head">
      <div className="drawer-head-main">
        {icon && <span className="drawer-head-icon" aria-hidden="true">{icon}</span>}
        <div className="drawer-title-wrap">
          <div className="drawer-title-row">
            {mode === "dialog" ? (
              <Dialog.Title className="drawer-title">{title}</Dialog.Title>
            ) : (
              <h2 className="drawer-title">{title}</h2>
            )}
            {badge != null && badge !== "" && <span className="drawer-head-badge mono">{badge}</span>}
          </div>
          {subtitle && <div className="drawer-subtitle mono truncate">{subtitle}</div>}
        </div>
      </div>
      <div className="drawer-head-actions">
        {headerActions}
        <Hint content="Close (Esc)" side="bottom">
          {mode === "dialog" ? (
            <Dialog.Close className="drawer-close-btn" aria-label={closeLabel}>
              <X size={14} strokeWidth={1.75} />
            </Dialog.Close>
          ) : (
            <button type="button" onClick={handleClose} className="drawer-close-btn" aria-label={closeLabel}>
              <X size={14} strokeWidth={1.75} />
            </button>
          )}
        </Hint>
      </div>
    </div>
  );

  const tabsInner = tabs ? <div className="drawer-tabs">{tabs}</div> : null;
  const bodyInner = (
    <div className={"drawer-body scroll-thin" + (bodyClassName ? " " + bodyClassName : "")}>
      {children}
    </div>
  );
  const footInner = footer ? <div className="drawer-foot">{footer}</div> : null;

  if (mode === "docked") {
    return (
      <aside
        className={"layer-inspector drawer-shell " + sizeCls + (className ? " " + className : "")}
        aria-label={label || title || "Inspector"}
        data-drawer-shell="docked"
      >
        {headerInner}
        {tabsInner}
        {bodyInner}
        {footInner}
      </aside>
    );
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) handleClose(); else onOpenChange?.(next); }}>
      <Dialog.Portal container={container || undefined}>
        <Dialog.Overlay className="drawer-backdrop" />
        <Dialog.Content
          className={"layer-drawer drawer-shell " + sizeCls + (className ? " " + className : "")}
          aria-label={label || title}
          onOpenAutoFocus={onOpenAutoFocus}
          data-drawer-shell="dialog"
        >
          <Dialog.Description className="sr-only">{label || title}</Dialog.Description>
          {headerInner}
          {tabsInner}
          {bodyInner}
          {footInner}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

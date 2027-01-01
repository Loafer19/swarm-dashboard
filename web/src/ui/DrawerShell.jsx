import React, { useEffect } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { Hint } from "./Tooltip.jsx";

const SIZE_CLASS = {
  sm: "drawer-size-sm",
  md: "drawer-size-md",
  lg: "drawer-size-lg",
};

/** Shared overlay header. ModalFrame and DrawerShell both use this so title, subtitle, and close stay the same size. */
export function OverlayHeader({
  icon = null,
  title,
  subtitle = null,
  badge = null,
  titleAs: TitleTag = "h2",
  titleId = undefined,
  headerActions = null,
  close = null,
}) {
  let iconNode = null;
  if (icon) {
    iconNode = React.isValidElement(icon)
      ? icon
      : React.createElement(icon, { size: 16, strokeWidth: 1.75, "aria-hidden": true });
  }
  return (
    <header className="overlay-head">
      <div className="overlay-head-main">
        {iconNode ? <span className="overlay-head-icon" aria-hidden="true">{iconNode}</span> : null}
        <div className="overlay-head-text">
          <div className="overlay-title-row">
            <TitleTag className="overlay-title" id={titleId}>{title}</TitleTag>
            {badge != null && badge !== "" ? <span className="overlay-head-badge mono">{badge}</span> : null}
          </div>
          {subtitle ? <p className="overlay-subtitle">{subtitle}</p> : null}
        </div>
      </div>
      {headerActions || close ? (
        <div className="overlay-head-actions">
          {headerActions}
          {close}
        </div>
      ) : null}
    </header>
  );
}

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

  const closeControl = (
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
  );
  const headerInner = (
    <OverlayHeader
      icon={icon}
      title={title}
      subtitle={subtitle}
      badge={badge}
      titleAs={mode === "dialog" ? Dialog.Title : "h2"}
      headerActions={headerActions}
      close={closeControl}
    />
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

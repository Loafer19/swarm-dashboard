import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { DrawerShell, OverlayHeader } from "./DrawerShell.jsx";

export function Drawer(props) {
  return <DrawerShell {...props} />;
}

export function ModalFrame({ as: Tag = "div", icon: Icon, title, subtitle, onClose, closeLabel, back = null, footer, children, bodyClassName = "", onSubmit }) {
  return (
    <Tag className="overlay-frame" onSubmit={onSubmit}>
      <OverlayHeader
        icon={Icon}
        title={title}
        subtitle={subtitle}
        close={back ? back : onClose ? (
          <button type="button" className="drawer-close-btn" onClick={onClose} aria-label={closeLabel || ("Close " + (title || "dialog"))}>
            <X size={14} strokeWidth={1.75} />
          </button>
        ) : null}
      />
      <div className={"overlay-body scroll-thin" + (bodyClassName ? " " + bodyClassName : "")}>{children}</div>
      {footer ? <footer className="overlay-foot">{footer}</footer> : null}
    </Tag>
  );
}

export function Modal({ open = true, onOpenChange, label, children, className = "", onOpenAutoFocus }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-backdrop" />
        <Dialog.Content className={"panel-solid modal-content" + (className ? " " + className : "")} aria-label={label} onOpenAutoFocus={onOpenAutoFocus}>
          <Dialog.Title className="sr-only">{label}</Dialog.Title>
          <Dialog.Description className="sr-only">{label}</Dialog.Description>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

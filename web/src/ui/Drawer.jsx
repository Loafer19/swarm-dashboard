import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";

export function Drawer({ open = true, onOpenChange, title, label, children, footer, container, onOpenAutoFocus }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal container={container || undefined}>
        <Dialog.Overlay className="drawer-backdrop" />
        <Dialog.Content className="layer-drawer" aria-label={label || title} onOpenAutoFocus={onOpenAutoFocus}>
          <div className="drawer-head">
            <Dialog.Title className="drawer-title">{title}</Dialog.Title>
            <Dialog.Description className="sr-only">{label || title}</Dialog.Description>
            <Dialog.Close className="close-x" aria-label={"Close " + (label || "dialog")}>
              <X size={16} strokeWidth={1.75} />
            </Dialog.Close>
          </div>
          <div className="drawer-body scroll-thin">{children}</div>
          {footer && <div className="drawer-foot">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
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

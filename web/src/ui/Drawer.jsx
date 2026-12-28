import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { DrawerShell } from "./DrawerShell.jsx";

export function Drawer(props) {
  return <DrawerShell {...props} />;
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

import React from "react";
import * as Popover from "@radix-ui/react-popover";

export function MenuPopover({ open, onOpenChange, trigger, children, align = "end" }) {
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="ui-popover panel-solid"
          align={align}
          sideOffset={6}
          onEscapeKeyDown={(e) => e.stopPropagation()}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

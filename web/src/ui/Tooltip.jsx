import React from "react";
import * as Tooltip from "@radix-ui/react-tooltip";

export function TooltipProvider({ children }) {
  return <Tooltip.Provider delayDuration={280}>{children}</Tooltip.Provider>;
}

export function Hint({ content, children, side = "bottom" }) {
  if (!content) return children;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className="ui-tooltip" side={side} sideOffset={6}>
          {content}
          <Tooltip.Arrow className="ui-tooltip-arrow" />
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

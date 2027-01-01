import React, { useId } from "react";
import * as Switch from "@radix-ui/react-switch";

export function Toggle({ checked, onCheckedChange, label, id, ariaLabel, disabled, "aria-label": ariaLabelProp }) {
  const generatedId = useId();
  const switchId = id || generatedId;
  const labelId = generatedId + "-label";
  const name = ariaLabel || ariaLabelProp;
  const hasLabel = label != null && label !== false && label !== "";
  return (
    <label className="ui-switch-row" htmlFor={switchId}>
      <Switch.Root
        id={switchId}
        checked={!!checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        className="ui-switch"
        aria-label={name || undefined}
        aria-labelledby={!name && hasLabel ? labelId : undefined}
      >
        <Switch.Thumb className="ui-switch-thumb" />
      </Switch.Root>
      {hasLabel ? <span id={labelId}>{label}</span> : null}
    </label>
  );
}

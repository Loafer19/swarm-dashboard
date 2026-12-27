import React from "react";
import * as Switch from "@radix-ui/react-switch";

export function Toggle({ checked, onCheckedChange, label, id }) {
  return (
    <label className="ui-switch-row" htmlFor={id}>
      <Switch.Root id={id} checked={!!checked} onCheckedChange={onCheckedChange} className="ui-switch">
        <Switch.Thumb className="ui-switch-thumb" />
      </Switch.Root>
      <span>{label}</span>
    </label>
  );
}
